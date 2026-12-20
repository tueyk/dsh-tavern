import path from 'node:path'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
import {
  CLOUD_ARCHIVE_JOB_ACTIVE, CLOUD_ARCHIVE_ZERO_VAULT_KEY,
  cloudArchivePaths, isProcessAlive, publicCloudArchiveJob, readCloudArchiveState, readJsonFile,
  resolveCliRoots, writeJsonFile,
} from '../../bin/cloud-archive-state.mjs'

function now() {
  return new Date().toISOString()
}

function errorWithCode(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

export function tavernHost(env = process.env) {
  if (env.DSH_TAVERN_UPDATE_CHANNEL === 'apk') return 'android'
  if (env.DSH_TAVERN_RUNTIME_HOST) return env.DSH_TAVERN_RUNTIME_HOST
  return process.versions.electron ? 'desktop' : 'cli'
}

function engineResultError(result) {
  const detail = result?.error
  return errorWithCode(
    typeof detail?.code === 'string' && detail.code ? detail.code : 'ENGINE_FAILED',
    typeof detail?.message === 'string' && detail.message ? detail.message : '云端存档操作失败',
  )
}

function runEngineRequest(request, { sourceRoot, paths, timeoutMs = 120_000 }) {
  const engineEntry = path.join(sourceRoot, 'android', 'native', 'sync-engine', 'bin', 'dsht-sync-engine.mjs')
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(process.execPath, [engineEntry], {
        cwd: paths.root,
        env: { ...process.env, DSH_TAVERN_CLOUD_ARCHIVE_DIR: paths.root },
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      reject(errorWithCode('ENGINE_SPAWN_FAILED', `无法启动同步引擎：${error?.message || error}`))
      return
    }
    let settled = false
    let buffer = ''
    let result = null
    let stderr = ''
    const decoder = new StringDecoder('utf8')
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill() } catch { /* already gone */ }
      reject(errorWithCode('ENGINE_TIMEOUT', '同步引擎操作超时，请稍后重试'))
    }, timeoutMs)
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve(value)
    }
    const handleLine = line => {
      const text = line.trim()
      if (!text) return
      let message
      try { message = JSON.parse(text) } catch { return }
      if (message?.type === 'result') result = message
    }
    child.stdout.on('data', chunk => {
      buffer += decoder.write(chunk)
      while (true) {
        const index = buffer.indexOf('\n')
        if (index < 0) break
        handleLine(buffer.slice(0, index))
        buffer = buffer.slice(index + 1)
      }
    })
    child.stderr.on('data', chunk => {
      stderr = (stderr + chunk.toString('utf8')).slice(-16 * 1024)
    })
    child.on('error', error => finish(errorWithCode('ENGINE_SPAWN_FAILED', `无法启动同步引擎：${error?.message || error}`)))
    child.on('close', (code, signal) => {
      buffer += decoder.end()
      if (buffer.trim()) handleLine(buffer)
      if (!result) {
        const detail = stderr.trim().split(/\r?\n/).at(-1) || `退出码 ${code ?? signal ?? '未知'}`
        finish(errorWithCode('ENGINE_EXITED', `同步引擎异常结束：${detail}`))
        return
      }
      if (result.ok !== true) {
        finish(engineResultError(result))
        return
      }
      finish(null, result.data)
    })
    try {
      child.stdin.end(JSON.stringify(request) + '\n')
    } catch (error) {
      finish(errorWithCode('ENGINE_INPUT_FAILED', `无法向同步引擎提交请求：${error?.message || error}`))
    }
  })
}

function launchHelper({ sourceRoot, paths, roots, env, jobId }) {
  const launcher = path.join(sourceRoot, 'bin', 'cloud-archive-launcher.mjs')
  const helper = path.join(sourceRoot, 'bin', 'cloud-archive-helper.mjs')
  const launchEnv = {
    ...env,
    DSH_HOME: roots.dshHome,
    DSH_TAVERN_CLI_HOME: env.DSH_TAVERN_CLI_HOME || roots.dshHome,
    DSH_TAVERN_RUNTIME_HOST: 'cli',
    DSH_TAVERN_CLOUD_ARCHIVE_DIR: paths.root,
  }
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(process.execPath, [launcher, process.execPath, helper, jobId], {
        cwd: paths.root,
        env: launchEnv,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      reject(errorWithCode('HELPER_LAUNCH_FAILED', `无法启动云端存档后台任务：${error?.message || error}`))
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill() } catch { /* already gone */ }
      reject(errorWithCode('HELPER_LAUNCH_TIMEOUT', '启动云端存档后台任务超时，请重试'))
    }, 25_000)
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve(value)
    }
    child.stdout.on('data', chunk => { stdout = (stdout + chunk.toString('utf8')).slice(-2000) })
    child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString('utf8')).slice(-4000) })
    child.on('error', error => finish(errorWithCode('HELPER_LAUNCH_FAILED', `无法启动云端存档后台任务：${error?.message || error}`)))
    child.on('close', code => {
      if (code === 0) {
        const pid = Number(stdout.trim().split(/\s+/).at(-1))
        finish(null, { pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null })
        return
      }
      finish(errorWithCode('HELPER_LAUNCH_FAILED', `无法启动云端存档后台任务：${stderr.trim() || `退出码 ${code}`}`))
    })
  })
}

async function readCurrentJob(paths) {
  let job = await readJsonFile(paths.jobFile, null)
  if (!job || typeof job !== 'object') return null
  if (!CLOUD_ARCHIVE_JOB_ACTIVE.has(job.status)) return job
  const updatedAt = Date.parse(job.updatedAt || job.createdAt || '') || 0
  const stale = job.helperPid
    ? !isProcessAlive(job.helperPid)
    : (Date.now() - updatedAt > 30_000)
  if (!stale) return job
  job = {
    ...job,
    status: 'failed',
    phase: 'interrupted',
    cancellable: false,
    pendingConfirm: null,
    error: { code: 'JOB_INTERRUPTED', message: '云端存档任务已中断，请重试。' },
    finishedAt: now(),
    updatedAt: now(),
  }
  await writeJsonFile(paths.jobFile, job).catch(() => {})
  return job
}

export function createCloudArchiveHandlers({ sourceRoot, env = process.env }) {
  const host = tavernHost(env)
  const supported = host === 'cli'
  const paths = cloudArchivePaths(env)
  const roots = supported ? resolveCliRoots({ sourceRoot, env }) : null

  async function ensureRoot() {
    await fs.mkdir(paths.root, { recursive: true, mode: 0o700 })
  }

  async function configuredSession() {
    const config = await readJsonFile(paths.configFile, null)
    const secret = await readJsonFile(paths.secretFile, null)
    if (!config?.serverUrl || !secret?.token) {
      throw errorWithCode('NOT_CONFIGURED', '请先填写服务器地址和访问令牌')
    }
    return { serverUrl: config.serverUrl, token: secret.token }
  }

  function assertSupported() {
    if (!supported) throw errorWithCode('UNSUPPORTED_HOST', '云端存档目前只支持命令行版酒馆')
  }

  async function status() {
    const config = await readJsonFile(paths.configFile, null).catch(() => null)
    const secret = await readJsonFile(paths.secretFile, null).catch(() => null)
    const state = await readCloudArchiveState(paths).catch(() => ({ baseline: null, visibleLocalBackupId: null }))
    const job = supported ? await readCurrentJob(paths).catch(() => null) : null
    return {
      supported,
      host,
      configured: Boolean(config?.serverUrl && secret?.token),
      serverUrl: typeof config?.serverUrl === 'string' ? config.serverUrl : '',
      baseline: state.baseline || null,
      visibleLocalBackupId: state.visibleLocalBackupId || null,
      job: publicCloudArchiveJob(job),
    }
  }

  async function connect(args) {
    assertSupported()
    const serverUrl = String(args?.serverUrl || '').trim().replace(/\/+$/, '')
    const token = String(args?.token || '').trim()
    if (!serverUrl) throw errorWithCode('INVALID_SERVER_URL', '请输入服务器地址')
    if (!token) throw errorWithCode('INVALID_TOKEN', '请输入访问令牌')
    let parsed
    try { parsed = new URL(serverUrl) } catch { throw errorWithCode('INVALID_SERVER_URL', '服务器地址格式不正确') }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw errorWithCode('INVALID_SERVER_URL', '服务器地址必须是 http 或 https')
    }
    await ensureRoot()
    const data = await runEngineRequest({ op: 'setup', serverUrl, token }, { sourceRoot, paths })
    await writeJsonFile(paths.configFile, { version: 1, serverUrl }, 0o600)
    await writeJsonFile(paths.secretFile, { version: 1, token }, 0o600)
    return {
      configured: true,
      serverUrl,
      setup: { status: data?.status || 'connected', plaintext: data?.plaintext === true },
    }
  }

  async function list() {
    assertSupported()
    const { serverUrl, token } = await configuredSession()
    const state = await readCloudArchiveState(paths)
    const data = await runEngineRequest({
      op: 'list',
      serverUrl,
      token,
      vaultKey: CLOUD_ARCHIVE_ZERO_VAULT_KEY,
      localStoreDir: paths.localSnapshotsDir,
      ...(state.visibleLocalBackupId ? { visibleLocalBackupId: state.visibleLocalBackupId } : {}),
    }, { sourceRoot, paths })
    const localBackups = (Array.isArray(data?.localBackups) ? data.localBackups : [])
      .filter(item => state.visibleLocalBackupId && item?.id === state.visibleLocalBackupId)
    return {
      ...(data || {}),
      localBackups,
      visibleLocalBackupId: state.visibleLocalBackupId || null,
      baseline: state.baseline || null,
    }
  }

  async function startJob(op, extra = {}) {
    assertSupported()
    await configuredSession()
    await ensureRoot()
    const existing = await readCurrentJob(paths)
    if (existing && CLOUD_ARCHIVE_JOB_ACTIVE.has(existing.status)) {
      throw errorWithCode('JOB_RUNNING', '已有云端存档任务正在进行，请等它完成')
    }
    const jobId = randomUUID()
    const createdAt = now()
    const job = {
      version: 1,
      jobId,
      op,
      ...(op === 'restore' ? { sourceKind: extra.sourceKind, sourceId: extra.sourceId } : {}),
      status: 'queued',
      phase: 'queued',
      createdAt,
      updatedAt: createdAt,
      startedAt: null,
      finishedAt: null,
      helperPid: null,
      progress: null,
      pendingConfirm: null,
      cancellable: false,
      result: null,
      error: null,
      restartError: null,
    }
    await writeJsonFile(paths.jobFile, job)
    try {
      await launchHelper({ sourceRoot, paths, roots, env, jobId })
    } catch (error) {
      const failed = {
        ...job,
        status: 'failed',
        phase: 'failed',
        error: { code: error?.code || 'HELPER_LAUNCH_FAILED', message: String(error?.message || error) },
        finishedAt: now(),
        updatedAt: now(),
      }
      await writeJsonFile(paths.jobFile, failed).catch(() => {})
      throw error
    }
    return { job: publicCloudArchiveJob(job) }
  }

  async function startRestore(args) {
    const sourceKind = args?.sourceKind
    if (sourceKind !== 'cloud' && sourceKind !== 'local') {
      throw errorWithCode('INVALID_RESTORE_SOURCE', '请选择要恢复的存档')
    }
    const sourceId = sourceKind === 'cloud' ? args?.snapshotId : (args?.localBackupId || args?.sourceId)
    if (typeof sourceId !== 'string' || !sourceId) {
      throw errorWithCode('INVALID_RESTORE_SOURCE', '缺少要恢复的存档')
    }
    return startJob('restore', { sourceKind, sourceId })
  }

  async function job() {
    assertSupported()
    return { job: publicCloudArchiveJob(await readCurrentJob(paths)) }
  }

  async function confirm() {
    assertSupported()
    const current = await readCurrentJob(paths)
    if (current && CLOUD_ARCHIVE_JOB_ACTIVE.has(current.status)) {
      throw errorWithCode('JOB_ACTIVE', '确认操作由后台任务处理')
    }
    throw errorWithCode('NO_CONFIRMATION', '没有等待确认的操作')
  }

  async function cancel() {
    assertSupported()
    const current = await readCurrentJob(paths)
    if (current && CLOUD_ARCHIVE_JOB_ACTIVE.has(current.status)) {
      throw errorWithCode('JOB_ACTIVE', '请在当前任务页取消')
    }
    throw errorWithCode('NO_JOB', '没有正在进行的云端存档任务')
  }

  return {
    async cloudArchiveStatus() {
      return status()
    },
    async cloudArchiveConnect(args) {
      return connect(args)
    },
    async cloudArchiveList() {
      return list()
    },
    async cloudArchiveStartUpload() {
      return startJob('upload')
    },
    async cloudArchiveStartRestore(args) {
      return startRestore(args)
    },
    async cloudArchiveJob() {
      return job()
    },
    async cloudArchiveConfirm(args) {
      return confirm(args)
    },
    async cloudArchiveCancel(args) {
      return cancel(args)
    },
  }
}
