import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const helperPath = path.join(repoRoot, 'bin', 'cloud-archive-helper.mjs')
const TOKEN = 'helper-test-token'

function readBuffer(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', chunk => chunks.push(Buffer.from(chunk)))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

async function freePort() {
  const server = net.createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

async function startFakeCloud() {
  const state = { vault: null, chunks: new Map(), manifests: new Map(), snapshots: [] }
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost')
    const pathname = url.pathname.startsWith('/cloud-save') ? url.pathname.slice('/cloud-save'.length) : url.pathname
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: { code: 'UNAUTHORIZED', message: 'unauthorized' } }))
      return
    }
    const json = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    try {
      if (req.method === 'GET' && pathname === '/v1/meta') return json(200, {
        ok: true, protocolVersion: 1, serverVersion: 'test', maxSnapshots: 10,
        maxChunkBytes: 4194368, maxManifestBytes: 8388608,
      })
      if (req.method === 'GET' && pathname === '/v1/vault') {
        if (!state.vault) return json(404, { ok: false, error: { code: 'not_found', message: 'vault not found' } })
        return json(200, { ok: true, vault: state.vault })
      }
      if (req.method === 'PUT' && pathname === '/v1/vault') {
        if (state.vault) return json(409, { ok: false, error: { code: 'exists', message: 'vault exists' } })
        state.vault = JSON.parse((await readBuffer(req)).toString('utf8'))
        return json(201, { ok: true, vault: state.vault })
      }
      if (req.method === 'POST' && pathname === '/v1/chunks/present') {
        // Keep the helper job alive long enough for the status-page probes below.
        await delay(400)
        const body = JSON.parse((await readBuffer(req)).toString('utf8'))
        return json(200, { ok: true, present: (body.ids || []).filter(id => state.chunks.has(id)) })
      }
      if (req.method === 'PUT' && pathname.startsWith('/v1/chunks/')) {
        const id = decodeURIComponent(pathname.slice('/v1/chunks/'.length))
        const existed = state.chunks.has(id)
        state.chunks.set(id, await readBuffer(req))
        return json(existed ? 200 : 201, { ok: true })
      }
      if (req.method === 'GET' && pathname.startsWith('/v1/chunks/')) {
        const id = decodeURIComponent(pathname.slice('/v1/chunks/'.length))
        if (!state.chunks.has(id)) return json(404, { ok: false, error: { code: 'not_found', message: 'chunk not found' } })
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        res.end(state.chunks.get(id))
        return
      }
      if (req.method === 'PUT' && pathname.startsWith('/v1/manifests/')) {
        const sha = decodeURIComponent(pathname.slice('/v1/manifests/'.length))
        const existed = state.manifests.has(sha)
        const bytes = await readBuffer(req)
        state.manifests.set(sha, bytes)
        return json(existed ? 200 : 201, { ok: true, sha256: sha, size: bytes.length })
      }
      if (req.method === 'POST' && pathname === '/v1/snapshots') {
        const body = JSON.parse((await readBuffer(req)).toString('utf8'))
        const manifest = state.manifests.get(body.manifestSha256)
        if (!manifest) return json(404, { ok: false, error: { code: 'not_found', message: 'manifest not found' } })
        const chunkIds = Array.isArray(body.chunkIds) ? body.chunkIds : []
        if (chunkIds.some(id => !state.chunks.has(id))) return json(404, { ok: false, error: { code: 'not_found', message: 'chunk not found' } })
        const snapshot = {
          id: body.id,
          committedAt: new Date().toISOString(),
          manifestSha256: body.manifestSha256,
          manifestSize: manifest.length,
          chunkCount: chunkIds.length,
          cipherBytes: chunkIds.reduce((sum, id) => sum + state.chunks.get(id).length, 0),
        }
        state.snapshots.push(snapshot)
        return json(200, { ok: true, snapshot, evicted: [] })
      }
      if (req.method === 'GET' && pathname === '/v1/snapshots') return json(200, { ok: true, snapshots: state.snapshots })
      if (req.method === 'GET' && /^\/v1\/snapshots\/[^/]+\/manifest$/.test(pathname)) {
        const id = decodeURIComponent(pathname.slice('/v1/snapshots/'.length, -'/manifest'.length))
        const snapshot = state.snapshots.find(item => item.id === id)
        if (!snapshot) return json(404, { ok: false, error: { code: 'not_found', message: 'snapshot not found' } })
        const manifest = state.manifests.get(snapshot.manifestSha256)
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        res.end(manifest)
        return
      }
      return json(404, { ok: false, error: { code: 'not_found', message: `no route ${req.method} ${pathname}` } })
    } catch (error) {
      return json(500, { ok: false, error: { code: 'internal', message: String(error?.message || error) } })
    }
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  return {
    url: `http://127.0.0.1:${port}/cloud-save`,
    close: () => new Promise(resolve => server.close(() => resolve())),
    state,
  }
}

function postJson(url, body) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body || {}), 'utf8')
    const req = http.request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) },
    }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(Buffer.from(chunk)))
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch (error) { reject(error) }
      })
    })
    req.on('error', reject)
    req.end(payload)
  })
}

function httpGetText(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'GET', headers }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(Buffer.from(chunk)))
      res.on('end', () => resolve({
        status: res.statusCode,
        contentType: String(res.headers['content-type'] || ''),
        text: Buffer.concat(chunks).toString('utf8'),
      }))
    })
    req.on('error', reject)
    req.end()
  })
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function waitForHelperJob(port, jobId) {
  const deadline = Date.now() + 25_000
  let lastError = null
  const confirmed = new Set()
  let statusPageProbed = false
  while (Date.now() < deadline) {
    try {
      const response = await postJson(`http://127.0.0.1:${port}/api/dsh-tavern/cloudArchiveJob`, { jobId })
      if (response?.ok && response.job) {
        if (!statusPageProbed) {
          statusPageProbed = true
          const page = await httpGetText(`http://127.0.0.1:${port}/`, { Accept: 'text/html,application/xhtml+xml' })
          assert.equal(page.status, 200)
          assert.match(page.contentType, /text\/html/)
          assert.match(page.text, /正在处理云端存档/)
          const api = await httpGetText(`http://127.0.0.1:${port}/api/dsh-tavern/runtime-generation`, { Accept: '*/*' })
          assert.equal(api.status, 503)
          assert.match(api.contentType, /application\/json/)
          assert.match(api.text, /TAVERN_RESTARTING/)
          const apiPage = await httpGetText(`http://127.0.0.1:${port}/api/dsh-tavern/runtime-generation`, { Accept: 'text/html' })
          assert.equal(apiPage.status, 503)
          assert.match(apiPage.text, /TAVERN_RESTARTING/)
        }
        const job = response.job
        if (job.pendingConfirm && !confirmed.has(job.pendingConfirm.id)) {
          confirmed.add(job.pendingConfirm.id)
          const answer = await postJson(`http://127.0.0.1:${port}/api/dsh-tavern/cloudArchiveConfirm`, {
            jobId, id: job.pendingConfirm.id, ok: true,
          })
          assert.equal(answer.ok, true, 'pending confirmation should be accepted')
        }
        if (job.status !== 'queued' && job.status !== 'running' && job.phase !== 'starting') return job
      }
    } catch (error) {
      lastError = error
    }
    await delay(150)
  }
  throw new Error(`helper job did not finish: ${lastError?.message || 'timeout'}`)
}

async function stopHelper(child) {
  if (!child || child.exitCode !== null) return
  child.kill()
  await Promise.race([once(child, 'exit'), delay(4000)])
}

async function waitForJobHistory(file, count) {
  const deadline = Date.now() + 3000
  while (Date.now() < deadline) {
    try {
      const rows = (await readFile(file, 'utf8')).split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
      if (rows.length >= count) return rows
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    await delay(50)
  }
  throw new Error('任务历史未写入')
}

test('CLI helper uploads and restores through the engine, updates local state, and keeps the access token out of the job', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'dsht-cloud-helper-'))
  const fake = await startFakeCloud()
  fake.state.vault = { formatVersion: 1, vaultId: '44444444-4444-4444-8444-444444444444', plaintext: true, createdAt: new Date().toISOString() }
  let child = null
  try {
    const dshHome = path.join(temp, '.dsh-tavern')
    const targetHome = path.join(temp, 'target-home')
    const stateDir = path.join(temp, 'state')
    const port = await freePort()
    await mkdir(path.join(dshHome, 'profile-data', 'tavern', 'data', 'chats'), { recursive: true })
    await mkdir(path.join(dshHome, 'profiles', 'tavern'), { recursive: true })
    await writeFile(path.join(dshHome, 'profile-data', 'tavern', 'data', 'chats', 'first.json'), JSON.stringify({ id: 'first', text: '第一章 · 灯火' }))
    await writeFile(path.join(dshHome, '.credentials.yaml'), 'deepseek:\n  apiKey: dummy-local-value\n')
    await writeFile(path.join(dshHome, 'profiles', 'tavern', 'cordis.patch.yml'), '- id: test\n')
    await mkdir(path.join(targetHome, 'profile-data', 'tavern', 'data', 'chats'), { recursive: true })
    await writeFile(path.join(targetHome, 'profile-data', 'tavern', 'data', 'chats', 'old.json'), JSON.stringify({ id: 'old' }))
    await writeFile(path.join(targetHome, '.credentials.yaml'), 'deepseek:\n  apiKey: old-value\n')
    await mkdir(stateDir, { recursive: true })
    await writeFile(path.join(stateDir, 'config.json'), JSON.stringify({ version: 1, serverUrl: fake.url }))
    await writeFile(path.join(stateDir, 'secret.json'), JSON.stringify({ version: 1, token: TOKEN }))
    await mkdir(path.join(stateDir, 'logs'), { recursive: true })
    await writeFile(path.join(stateDir, 'logs', 'cloud-archive.log'), 'OLD-LOG\n' + 'x'.repeat(520 * 1024))
    await writeFile(path.join(stateDir, 'state.json'), JSON.stringify({
      version: 1,
      baseline: { kind: 'cloud', id: 'previous-snapshot', summary: { files: 1000, bytes: 1000000, chats: 10 } },
      visibleLocalBackupId: null,
    }))

    const env = {
      ...process.env,
      DSH_HOME: dshHome,
      DSH_TAVERN_RUNTIME_HOST: 'cli',
      DSH_TAVERN_PORT: String(port),
      DSH_TAVERN_CLOUD_ARCHIVE_DIR: stateDir,
    }
    const uploadId = '22222222-2222-4222-8222-222222222222'
    await writeFile(path.join(stateDir, 'job.json'), JSON.stringify({
      version: 1, jobId: uploadId, op: 'upload', status: 'queued', phase: 'queued',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    }))
    child = spawn(process.execPath, [helperPath, uploadId], { cwd: stateDir, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8') })
    const uploadJob = await waitForHelperJob(port, uploadId)
    assert.equal(uploadJob.status, 'succeeded', stderr || JSON.stringify(uploadJob))
    assert.equal(uploadJob.result.status, 'uploaded')
    assert.equal(fake.state.snapshots.length, 1)
    assert.equal(JSON.stringify(uploadJob).includes(TOKEN), false)
    assert.equal(JSON.stringify(uploadJob).includes(fake.url), false)
    const stateAfterUpload = JSON.parse(await readFile(path.join(stateDir, 'state.json'), 'utf8'))
    assert.equal(stateAfterUpload.baseline.kind, 'cloud')
    assert.equal(stateAfterUpload.baseline.id, uploadJob.result.snapshot.id)
    const historyAfterUpload = await waitForJobHistory(path.join(stateDir, 'logs', 'jobs.jsonl'), 1)
    assert.equal(historyAfterUpload[0].jobId, uploadId)
    assert.equal(historyAfterUpload[0].op, 'upload')
    assert.equal(historyAfterUpload[0].status, 'succeeded')
    assert.equal(historyAfterUpload[0].resultStatus, 'uploaded')
    assert.equal(historyAfterUpload[0].error, null)
    assert.equal(JSON.stringify(historyAfterUpload).includes(TOKEN), false)
    assert.equal(JSON.stringify(historyAfterUpload).includes(fake.url), false)
    const rotated = await readFile(path.join(stateDir, 'logs', 'cloud-archive.log.1'), 'utf8')
    assert.match(rotated, /^OLD-LOG\n/)
    const currentLog = await readFile(path.join(stateDir, 'logs', 'cloud-archive.log'), 'utf8')
    assert.equal(currentLog.includes('xxxxxxxxxx'), false)
    assert.match(currentLog, /开始任务/)
    await stopHelper(child)
    child = null
    await delay(300)

    const restoreId = '33333333-3333-4333-8333-333333333333'
    await writeFile(path.join(stateDir, 'job.json'), JSON.stringify({
      version: 1, jobId: restoreId, op: 'restore', sourceKind: 'cloud', sourceId: uploadJob.result.snapshot.id,
      status: 'queued', phase: 'queued', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    }))
    const restoreEnv = { ...env, DSH_HOME: targetHome }
    child = spawn(process.execPath, [helperPath, restoreId], { cwd: stateDir, env: restoreEnv, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    stderr = ''
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8') })
    const restoreJob = await waitForHelperJob(port, restoreId)
    assert.equal(restoreJob.status, 'succeeded', stderr || JSON.stringify(restoreJob))
    assert.equal(restoreJob.result.status, 'restored')
    assert.equal(JSON.stringify(restoreJob).includes(TOKEN), false)
    const restoredChat = await readFile(path.join(targetHome, 'profile-data', 'tavern', 'data', 'chats', 'first.json'), 'utf8')
    assert.match(restoredChat, /灯火/)
    const targetFiles = await readdir(path.join(targetHome, 'profile-data', 'tavern', 'data', 'chats'))
    assert.deepEqual(targetFiles, ['first.json'])
    const credentials = await readFile(path.join(targetHome, '.credentials.yaml'), 'utf8')
    assert.match(credentials, /dummy-local-value/)
    const stateAfterRestore = JSON.parse(await readFile(path.join(stateDir, 'state.json'), 'utf8'))
    assert.equal(stateAfterRestore.baseline.kind, 'cloud')
    assert.equal(stateAfterRestore.baseline.id, uploadJob.result.snapshot.id)
    assert.ok(stateAfterRestore.visibleLocalBackupId)
    const localSnaps = await readdir(path.join(stateDir, 'local-snapshots'))
    assert.ok(localSnaps.includes(stateAfterRestore.visibleLocalBackupId))
    assert.equal(localSnaps.some(name => name.startsWith('.tmp-')), false)
    const historyAfterRestore = await waitForJobHistory(path.join(stateDir, 'logs', 'jobs.jsonl'), 2)
    assert.equal(historyAfterRestore[1].jobId, restoreId)
    assert.equal(historyAfterRestore[1].op, 'restore')
    assert.equal(historyAfterRestore[1].status, 'succeeded')
    assert.equal(historyAfterRestore[1].resultStatus, 'restored')
    assert.equal(JSON.stringify(historyAfterRestore).includes(TOKEN), false)
    await stopHelper(child)
    child = null
  } finally {
    await stopHelper(child)
    await fake.close()
    await rm(temp, { recursive: true, force: true })
  }
})
