#!/usr/bin/env node

// Runs detached from the tavern server: stops the CLI service, executes one sync-engine
// operation while serving a small same-origin job endpoint, then starts the service again.
import http from 'node:http'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { StringDecoder } from 'node:string_decoder'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  CLOUD_ARCHIVE_UPLOAD_SOURCE, CLOUD_ARCHIVE_ZERO_VAULT_KEY,
  cloudArchivePaths, publicCloudArchiveJob, readCloudArchiveState, readJsonFile,
  resolveCliRoots, writeCloudArchiveState, writeJsonFile,
} from './cloud-archive-state.mjs'
import { acceptsHtmlNavigation, WAITING_PAGE_HTML } from './cloud-archive-status-page.mjs'
import { recoverCloudArchiveBeforeStart } from './cloud-archive-recovery.mjs'
import { isPortOpen, readPidRecord, stopRecordedService } from './service-stop.mjs'
import { resolveBindHost, resolveServicePort } from './service-address.mjs'

const jobId = process.argv[2] || ''
const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const engineEntry = path.join(appRoot, 'android', 'native', 'sync-engine', 'bin', 'dsht-sync-engine.mjs')
const paths = cloudArchivePaths()
const roots = resolveCliRoots({ sourceRoot: appRoot })
const logFile = paths.logFile
const jobHistoryFile = path.join(paths.logsDir, 'jobs.jsonl')
const LOG_ROTATE_BYTES = 512 * 1024
const JOB_HISTORY_LIMIT = 30

function now() {
  return new Date().toISOString()
}

let logChain = Promise.resolve()
function log(message) {
  const line = `${now()} ${String(message).replace(/\r?\n/g, ' ')}\n`
  logChain = logChain.then(async () => {
    try {
      await fs.mkdir(paths.logsDir, { recursive: true, mode: 0o700 })
      const stat = await fs.stat(logFile).catch(() => null)
      if (stat && stat.size >= LOG_ROTATE_BYTES) await fs.rename(logFile, `${logFile}.1`).catch(() => {})
      await fs.appendFile(logFile, line, { mode: 0o600 })
    } catch { /* logging must not stop the job */ }
  })
  return logChain
}

function jobHistoryRecord(job) {
  const result = job.result && typeof job.result === 'object' ? job.result : null
  return {
    version: 1,
    jobId: job.jobId,
    op: job.op,
    sourceKind: job.sourceKind || null,
    sourceId: job.sourceId || null,
    status: job.status,
    startedAt: job.startedAt || null,
    finishedAt: job.finishedAt || null,
    phase: job.phase || null,
    error: job.error ? { code: job.error.code || '', message: String(job.error.message || '') } : null,
    restartError: job.restartError ? String(job.restartError) : null,
    progress: job.progress || null,
    resultStatus: result ? result.status || null : null,
    warnings: Array.isArray(result?.warnings) ? result.warnings.slice(0, 20).map(String) : [],
  }
}

async function recordJobHistory(job) {
  if (!job || !job.jobId) return
  try {
    await fs.mkdir(paths.logsDir, { recursive: true, mode: 0o700 })
    let lines = []
    try {
      lines = (await fs.readFile(jobHistoryFile, 'utf8')).split(/\r?\n/).filter(Boolean)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    const record = jobHistoryRecord(job)
    let replaced = false
    if (lines.length) {
      try {
        if (JSON.parse(lines[lines.length - 1])?.jobId === job.jobId) {
          lines[lines.length - 1] = JSON.stringify(record)
          replaced = true
        }
      } catch { /* keep the existing line and append */ }
    }
    if (!replaced) lines.push(JSON.stringify(record))
    if (lines.length > JOB_HISTORY_LIMIT) lines = lines.slice(-JOB_HISTORY_LIMIT)
    const temp = `${jobHistoryFile}.tmp-${process.pid}-${Date.now()}`
    await fs.writeFile(temp, lines.join('\n') + '\n', { mode: 0o600 })
    await fs.rename(temp, jobHistoryFile)
  } catch (error) {
    void log(`写入任务历史失败：${error?.message || error}`)
  }
}

let activeJob = null
let jobWriteChain = Promise.resolve()
let lastPersistAt = 0

function snapshotJob() {
  return JSON.parse(JSON.stringify(activeJob))
}

function persistJob(force = false) {
  if (!activeJob) return Promise.resolve()
  const nowMs = Date.now()
  if (!force && nowMs - lastPersistAt < 120) return jobWriteChain
  lastPersistAt = nowMs
  const snapshot = snapshotJob()
  jobWriteChain = jobWriteChain
    .then(() => writeJsonFile(paths.jobFile, snapshot))
    .catch(error => { void log(`写入任务状态失败：${error?.message || error}`) })
  return jobWriteChain
}

function updateJob(patch, { force = true } = {}) {
  if (!activeJob) return Promise.resolve()
  activeJob = { ...activeJob, ...patch, updatedAt: now() }
  return persistJob(force)
}

function publicJob() {
  return publicCloudArchiveJob(activeJob)
}

function safeResult(result) {
  if (!result || typeof result !== 'object') return null
  return JSON.parse(JSON.stringify(result))
}

async function readBody(req, limit = 64 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += bytes.length
    if (size > limit) throw new Error('request too large')
    chunks.push(bytes)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  return JSON.parse(text)
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  })
  res.end(body)
}

function sendWaitingPage(res, headOnly = false) {
  const body = WAITING_PAGE_HTML
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  })
  res.end(headOnly ? undefined : body)
}

let activeServer = null
let engineChild = null
let cancelRequested = false
let settled = false

function handleProgress(fields, op) {
  const phase = typeof fields.phase === 'string' ? fields.phase : activeJob.phase
  let cancellable = true
  if (op === 'upload') {
    const uploadDone = fields.phase === 'upload' && Number(fields.total) > 0 && Number(fields.done) >= Number(fields.total)
    cancellable = fields.phase === 'scan' || (fields.phase === 'upload' && !uploadDone)
  } else if (op === 'restore') {
    cancellable = !['staged', 'apply'].includes(fields.phase)
  }
  if (cancelRequested) cancellable = false
  return updateJob({ phase, progress: fields, cancellable }, { force: false })
}

function handleConfirm(fields) {
  const { type: _type, event: _event, id, ...rest } = fields
  if (typeof id !== 'string' || !id) return Promise.resolve()
  return updateJob({ pendingConfirm: { id, ...rest } })
}

function answerConfirm(id, ok) {
  if (!activeJob?.pendingConfirm || activeJob.pendingConfirm.id !== id || !engineChild?.stdin?.writable) return false
  const next = { ...activeJob, pendingConfirm: null, updatedAt: now() }
  activeJob = next
  persistJob(true)
  try {
    engineChild.stdin.write(JSON.stringify({ type: 'confirm', id, ok: ok === true }) + '\n')
  } catch (error) {
    void log(`回答确认失败：${error?.message || error}`)
    return false
  }
  return true
}

function requestCancel() {
  if (!activeJob || !activeJob.cancellable || cancelRequested) return { cancelled: false, reason: '当前阶段不能取消' }
  cancelRequested = true
  const pending = activeJob.pendingConfirm
  if (pending && engineChild?.stdin?.writable) {
    activeJob = { ...activeJob, phase: 'cancelling', cancellable: false, pendingConfirm: null, updatedAt: now() }
    persistJob(true)
    try { engineChild.stdin.write(JSON.stringify({ type: 'cancel' }) + '\n') } catch { /* close notices cancel */ }
    return { cancelled: true }
  }
  activeJob = { ...activeJob, phase: 'cancelling', cancellable: false, pendingConfirm: null, updatedAt: now() }
  persistJob(true)
  if (engineChild) {
    try { engineChild.kill() } catch { /* already gone */ }
  }
  return { cancelled: true }
}

async function startStatusServer(bindHost, port) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost')
    if (req.method !== 'POST') {
      if (!url.pathname.startsWith('/api/') && acceptsHtmlNavigation(req)) {
        sendWaitingPage(res, req.method === 'HEAD')
        return
      }
      sendJson(res, 503, { ok: false, error: { code: 'TAVERN_RESTARTING', message: '酒馆正在处理云端存档，稍后会自动恢复。' } })
      return
    }
    if (url.pathname === '/api/dsh-tavern/cloudArchiveJob') {
      try {
        const body = await readBody(req)
        if (body?.jobId && body.jobId !== jobId) {
          sendJson(res, 200, { ok: false, error: { code: 'JOB_NOT_FOUND', message: '找不到这个云端存档任务' } })
          return
        }
        sendJson(res, 200, { ok: true, job: publicJob(), runtimeGeneration: `cloud-archive-${jobId}` })
      } catch (error) {
        sendJson(res, 400, { ok: false, error: { code: 'BAD_REQUEST', message: String(error?.message || error) } })
      }
      return
    }
    if (url.pathname === '/api/dsh-tavern/cloudArchiveConfirm') {
      try {
        const body = await readBody(req)
        if (body?.jobId && body.jobId !== jobId) {
          sendJson(res, 200, { ok: false, error: { code: 'JOB_NOT_FOUND', message: '找不到这个云端存档任务' } })
          return
        }
        if (!answerConfirm(body?.id, body?.ok === true)) {
          sendJson(res, 200, { ok: false, error: { code: 'NO_CONFIRMATION', message: '没有等待确认的操作' } })
          return
        }
        sendJson(res, 200, { ok: true, accepted: true })
      } catch (error) {
        sendJson(res, 400, { ok: false, error: { code: 'BAD_REQUEST', message: String(error?.message || error) } })
      }
      return
    }
    if (url.pathname === '/api/dsh-tavern/cloudArchiveCancel') {
      try {
        const body = await readBody(req)
        if (body?.jobId && body.jobId !== jobId) {
          sendJson(res, 200, { ok: false, error: { code: 'JOB_NOT_FOUND', message: '找不到这个云端存档任务' } })
          return
        }
        const result = requestCancel()
        sendJson(res, 200, { ok: true, ...result })
      } catch (error) {
        sendJson(res, 400, { ok: false, error: { code: 'BAD_REQUEST', message: String(error?.message || error) } })
      }
      return
    }
    sendJson(res, 503, { ok: false, error: { code: 'TAVERN_RESTARTING', message: '酒馆正在处理云端存档，稍后会自动恢复。' } })
  })
  const deadline = Date.now() + 15_000
  for (;;) {
    try {
      await new Promise((resolve, reject) => {
        const onError = error => { server.off('listening', onListening); reject(error) }
        const onListening = () => { server.off('error', onError); resolve() }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen({ host: bindHost, port })
      })
      return server
    } catch (error) {
      if (error?.code !== 'EADDRINUSE' || Date.now() >= deadline) throw error
      await sleep(200)
    }
  }
}

async function closeStatusServer(server) {
  if (!server) return
  await new Promise(resolve => {
    server.close(() => resolve())
    server.closeAllConnections?.()
  })
}

function runEngine(request) {
  return new Promise(resolve => {
    let child
    try {
      child = spawn(process.execPath, [engineEntry], {
        cwd: paths.root,
        env: { ...process.env, DSH_TAVERN_CLOUD_ARCHIVE_DIR: paths.root },
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolve({ type: 'result', ok: false, error: { code: 'ENGINE_SPAWN_FAILED', message: `无法启动同步引擎：${error?.message || error}` } })
      return
    }
    engineChild = child
    let buffer = ''
    let stderr = ''
    let result = null
    let spawnError = null
    const decoder = new StringDecoder('utf8')
    const handleLine = line => {
      const text = line.trim()
      if (!text) return
      let message
      try { message = JSON.parse(text) } catch { return }
      if (message?.type === 'event') {
        const { type: _type, ...fields } = message
        if (fields.event === 'progress') void handleProgress(fields, request.op)
        else if (fields.event === 'confirm') void handleConfirm(fields)
        return
      }
      if (message?.type === 'result') result = message
    }
    child.stdout.on('data', chunk => {
      buffer += decoder.write(chunk)
      while (true) {
        const index = buffer.indexOf('\n')
        if (index < 0) break
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        handleLine(line)
      }
    })
    child.stderr.on('data', chunk => {
      stderr = (stderr + chunk.toString('utf8')).slice(-64 * 1024)
    })
    child.on('error', error => {
      spawnError = error
    })
    child.on('close', (code, signal) => {
      buffer += decoder.end()
      if (buffer.trim()) handleLine(buffer)
      engineChild = null
      if (!result) {
        if (cancelRequested) {
          resolve({ type: 'result', ok: true, data: { status: 'cancelled', reason: 'cancel' } })
          return
        }
        const detail = stderr.trim().split(/\r?\n/).at(-1) || spawnError?.message || `同步引擎退出（${signal || code}）`
        resolve({ type: 'result', ok: false, error: { code: 'ENGINE_EXITED', message: `同步引擎异常结束：${detail}` } })
        return
      }
      if (result.ok !== true && stderr.trim()) void log(`同步引擎错误输出：${stderr.trim().slice(-4000)}`)
      resolve(result)
    })
    try {
      child.stdin.write(JSON.stringify(request) + '\n')
    } catch (error) {
      if (!result) resolve({ type: 'result', ok: false, error: { code: 'ENGINE_INPUT_FAILED', message: String(error?.message || error) } })
    }
  })
}

function engineRequest(config, secret, state, job) {
  if (!config?.serverUrl || !secret?.token) throw new Error('尚未配置云端服务器地址和访问令牌')
  const base = {
    serverUrl: config.serverUrl,
    token: secret.token,
    vaultKey: CLOUD_ARCHIVE_ZERO_VAULT_KEY,
    roots,
  }
  if (job.op === 'upload') {
    return {
      op: 'upload',
      ...base,
      scanRoot: roots.dshHome,
      source: CLOUD_ARCHIVE_UPLOAD_SOURCE,
      producer: { appVersionName: 'cli' },
      baseline: state.baseline || null,
    }
  }
  const sourceKind = job.sourceKind
  const sourceId = job.sourceId
  const workDir = path.join(paths.workDir, job.jobId)
  const rollbackDir = path.join(paths.rollbackDir, job.jobId)
  return {
    op: 'restore',
    ...base,
    sourceKind,
    ...(sourceKind === 'cloud' ? { snapshotId: sourceId } : { localBackupId: sourceId }),
    targetDshHome: roots.dshHome,
    localStoreDir: paths.localSnapshotsDir,
    visibleLocalBackupId: state.visibleLocalBackupId || undefined,
    workDir,
    rollbackDir,
    journalPath: paths.journalFile,
    downloadCacheDir: paths.cacheDir,
  }
}

async function afterEngineSuccess(job, data, state) {
  if (!data || typeof data !== 'object') return { jobStatus: 'failed', error: { code: 'INVALID_RESULT', message: '同步引擎返回了无效结果' } }
  if (data.status === 'cancelled') {
    return { jobStatus: 'cancelled', result: data }
  }
  const patch = { result: data }
  let stateWarning = null
  try {
    if (job.op === 'upload' && (data.status === 'uploaded' || data.status === 'identical')) {
      const id = data.status === 'uploaded' ? data.snapshot?.id : data.matched?.id
      if (id) {
        await writeCloudArchiveState(paths, {
          ...state,
          baseline: { kind: 'cloud', id, ...(data.summary ? { summary: data.summary } : {}) },
        })
      }
    } else if (job.op === 'restore' && data.status === 'restored') {
      const sourceKind = data.sourceKind || job.sourceKind
      const sourceId = data.sourceId || job.sourceId
      await writeCloudArchiveState(paths, {
        ...state,
        visibleLocalBackupId: data.visibleLocalBackupId || state.visibleLocalBackupId || null,
        baseline: sourceKind && sourceId
          ? { kind: sourceKind, id: sourceId, ...(data.summary ? { summary: data.summary } : {}) }
          : state.baseline,
      })
    }
  } catch (error) {
    stateWarning = `保存本机状态失败：${error?.message || error}`
  }
  return { jobStatus: 'succeeded', result: data, ...(stateWarning ? { stateWarning } : {}) }
}

async function cleanupWork(job) {
  try {
    await fs.access(paths.journalFile)
    return
  } catch { /* no pending apply journal */ }
  const dirs = [path.join(paths.workDir, job.jobId), path.join(paths.rollbackDir, job.jobId)]
  for (const dir of dirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
}

async function run() {
  if (!jobId) throw new Error('缺少任务 ID')
  const initial = await readJsonFile(paths.jobFile, null)
  if (!initial || initial.jobId !== jobId) throw new Error('任务记录不存在或已过期')
  if (!['queued', 'running'].includes(initial.status)) return
  activeJob = {
    ...initial,
    status: 'running',
    phase: 'stopping',
    helperPid: process.pid,
    startedAt: initial.startedAt || now(),
    updatedAt: now(),
    pendingConfirm: null,
    cancellable: true,
    progress: null,
  }
  await persistJob(true)
  await log(`开始任务 ${jobId}（${activeJob.op}）`)

  // A previous apply may have been interrupted; never sync or start tavern on a half-applied tree.
  await recoverCloudArchiveBeforeStart({ paths, log: line => void log(line) })

  const config = await readJsonFile(paths.configFile, null)
  const secret = await readJsonFile(paths.secretFile, null)
  const state = await readCloudArchiveState(paths)
  if (!config?.serverUrl || !secret?.token) throw new Error('尚未配置云端服务器地址和访问令牌')
  let request
  try { request = engineRequest(config, secret, state, activeJob) } catch (error) { throw new Error(String(error?.message || error)) }

  const pidFile = path.join(roots.dshHome, 'logs', 'tavern.pid.json')
  const record = readPidRecord(pidFile)
  const port = resolveServicePort(record?.port ?? process.env.DSH_TAVERN_PORT)
  const bindHost = resolveBindHost(record?.bindHost ?? process.env.DSH_TAVERN_BIND ?? '127.0.0.1')

  // Give the starting RPC response time to reach the browser before the server goes away.
  await sleep(700)
  if (!cancelRequested) {
    await persistJob(true)
    try {
      await stopRecordedService({ home: roots.dshHome, host: 'cli', pidFile })
    } catch (error) {
        await log(`停止酒馆失败：${error?.message || error}`)
        activeJob = { ...activeJob, status: 'failed', phase: 'failed', cancellable: false, error: { code: 'TAVERN_STOP_FAILED', message: `无法停止酒馆：${error?.message || error}` }, finishedAt: now(), updatedAt: now() }
        await persistJob(true)
        await recordJobHistory(activeJob)
        return
    }
    const stopDeadline = Date.now() + 12_000
    while (await isPortOpen(port, bindHost)) {
      if (Date.now() >= stopDeadline) {
          activeJob = { ...activeJob, status: 'failed', phase: 'failed', cancellable: false, error: { code: 'TAVERN_STOP_TIMEOUT', message: '酒馆服务未能及时停止，请稍后重试。' }, finishedAt: now(), updatedAt: now() }
          await persistJob(true)
          await log('停止酒馆超时')
          await recordJobHistory(activeJob)
          return
      }
      await sleep(100)
    }
  }

  let result
  if (!cancelRequested) {
    try {
      activeJob = { ...activeJob, phase: 'running', cancellable: true, updatedAt: now() }
      await persistJob(true)
      activeServer = await startStatusServer(bindHost, port)
      result = await runEngine(request)
    } catch (error) {
      result = { type: 'result', ok: false, error: { code: 'HELPER_ERROR', message: String(error?.message || error) } }
    }
  } else {
    result = { type: 'result', ok: true, data: { status: 'cancelled', reason: 'cancel' } }
  }

  let finalStatus = 'failed'
  let error = null
  let resultData = null
  let stateWarning = null
  if (result?.ok !== true) {
    if (cancelRequested) {
      finalStatus = 'cancelled'
      resultData = { status: 'cancelled', reason: 'cancel' }
    } else {
      finalStatus = 'failed'
      error = {
        code: typeof result?.error?.code === 'string' ? result.error.code : 'SYNC_FAILED',
        message: String(result?.error?.message || '云端存档操作失败'),
      }
    }
  } else {
    const outcome = await afterEngineSuccess(activeJob, result.data, state)
    finalStatus = outcome.jobStatus
    error = outcome.error || null
    resultData = outcome.result || null
    stateWarning = outcome.stateWarning || null
  }
  await cleanupWork(activeJob)
  activeJob = {
    ...activeJob,
    status: finalStatus,
    phase: 'starting',
    cancellable: false,
    pendingConfirm: null,
    error,
    result: resultData,
    ...(stateWarning ? { stateWarning } : {}),
    finishedAt: now(),
    updatedAt: now(),
  }
  await persistJob(true)
  await log(`任务结束：${finalStatus}${error ? `（${error.code}：${error.message}）` : ''}`)
  await recordJobHistory(activeJob)
  if (activeServer) {
    await closeStatusServer(activeServer)
    activeServer = null
  }

  // Start the tavern again even when cancelled or failed; the browser page normally reconnects.
  try {
    await recoverCloudArchiveBeforeStart({ paths, log: line => void log(line) })
    process.env.DSH_HOME = roots.dshHome
    process.env.DSH_TAVERN_CLI_HOME = roots.dshHome
    process.env.DSH_TAVERN_RUNTIME_HOST = 'cli'
    process.env.DSH_TAVERN_NO_OPEN = '1'
    const { startService } = await import('./service-lifecycle.mjs')
    await startService()
    activeJob = { ...activeJob, phase: 'done', updatedAt: now() }
    await persistJob(true)
    await log('酒馆服务已重新启动')
    settled = true
  } catch (startError) {
    const message = String(startError?.message || startError)
    activeJob = { ...activeJob, phase: 'restart-failed', restartError: `酒馆自动重启失败：${message}`, updatedAt: now() }
    await persistJob(true)
    await log(`酒馆重启失败：${message}`)
    // Keep the status endpoint available briefly so the page can display the failure.
    try {
      activeServer = await startStatusServer(bindHost, port)
    } catch { activeServer = null }
  }
  await recordJobHistory(activeJob)
}

let failureLogged = false
run().catch(async error => {
  const message = String(error?.message || error)
  if (!failureLogged) {
    failureLogged = true
    await log(`任务异常：${message}`)
  }
  if (activeJob) {
    activeJob = {
      ...activeJob,
      status: 'failed',
      phase: 'failed',
      cancellable: false,
      pendingConfirm: null,
      error: { code: 'HELPER_FAILED', message },
      finishedAt: activeJob.finishedAt || now(),
      updatedAt: now(),
    }
    await persistJob(true)
  } else {
    try {
      const pending = await readJsonFile(paths.jobFile, null)
      if (pending && pending.jobId === jobId) {
        activeJob = {
          ...pending,
          status: 'failed',
          phase: 'failed',
          cancellable: false,
          pendingConfirm: null,
          error: { code: 'HELPER_FAILED', message },
          finishedAt: pending.finishedAt || now(),
          updatedAt: now(),
        }
        await persistJob(true)
      }
    } catch { /* best-effort failure record */ }
  }
  if (activeJob) await recordJobHistory(activeJob)
  process.exitCode = 1
}).finally(async () => {
  if (activeJob?.phase === 'restart-failed') {
    // Rebound for a page poll; leave enough time to show it, then release the port.
    await sleep(60_000)
    if (activeServer) await closeStatusServer(activeServer)
  }
  await jobWriteChain.catch(() => {})
})
