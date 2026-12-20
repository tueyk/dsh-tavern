import assert from 'node:assert/strict'
import http from 'node:http'
import { promises as fs } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createCloudArchiveHandlers } from '../tavern-plugin/lib/cloud-archive-host.js'
import { cloudArchivePaths, cloudArchiveStateRoot } from '../bin/cloud-archive-state.mjs'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

async function readJson(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  const text = Buffer.concat(chunks).toString('utf8')
  return text ? JSON.parse(text) : {}
}

async function startFakeCloud(token) {
  const state = { vault: null, snapshots: [] }
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost')
    const pathname = url.pathname.startsWith('/cloud-save') ? url.pathname.slice('/cloud-save'.length) : url.pathname
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: { code: 'UNAUTHORIZED', message: 'unauthorized' } }))
      return
    }
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    try {
      if (req.method === 'GET' && pathname === '/v1/meta') {
        send(200, { ok: true, protocolVersion: 1, maxSnapshots: 10 })
        return
      }
      if (req.method === 'GET' && pathname === '/v1/vault') {
        if (!state.vault) send(404, { ok: false, error: { code: 'not_found', message: 'vault not found' } })
        else send(200, { ok: true, vault: state.vault })
        return
      }
      if (req.method === 'PUT' && pathname === '/v1/vault') {
        if (state.vault) { send(409, { ok: false, error: { code: 'exists', message: 'vault exists' } }); return }
        state.vault = await readJson(req)
        send(201, { ok: true, vault: state.vault })
        return
      }
      if (req.method === 'GET' && pathname === '/v1/snapshots') {
        send(200, { ok: true, snapshots: state.snapshots })
        return
      }
      send(404, { ok: false, error: { code: 'not_found', message: `no route ${req.method} ${pathname}` } })
    } catch (error) {
      send(500, { ok: false, error: { code: 'internal', message: String(error?.message || error) } })
    }
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  return {
    url: `http://127.0.0.1:${address.port}/cloud-save`,
    close: () => new Promise(resolve => server.close(() => resolve())),
  }
}

test('sync state defaults stay outside DSH_HOME and honor the override', () => {
  const override = path.join(os.tmpdir(), 'dsht-cloud-state-override')
  assert.equal(cloudArchiveStateRoot({ DSH_TAVERN_CLOUD_ARCHIVE_DIR: override }), path.resolve(override))
  const paths = cloudArchivePaths({ DSH_TAVERN_CLOUD_ARCHIVE_DIR: override })
  assert.equal(paths.root, path.resolve(override))
  assert.equal(paths.jobFile, path.join(path.resolve(override), 'job.json'))
  assert.equal(paths.journalFile, path.join(path.resolve(override), 'apply-journal.json'))
})

test('CLI host supports cloud archive while other hosts report unsupported', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'dsht-cloud-host-'))
  try {
    const android = createCloudArchiveHandlers({
      sourceRoot: repoRoot,
      env: { DSH_TAVERN_RUNTIME_HOST: 'android', DSH_TAVERN_CLOUD_ARCHIVE_DIR: path.join(temp, 'android') },
    })
    const androidStatus = await android.cloudArchiveStatus()
    assert.deepEqual({ supported: androidStatus.supported, host: androidStatus.host }, { supported: false, host: 'android' })
    await assert.rejects(() => android.cloudArchiveStartUpload(), /只支持命令行版/)

    const cli = createCloudArchiveHandlers({
      sourceRoot: repoRoot,
      env: { DSH_TAVERN_RUNTIME_HOST: 'cli', DSH_HOME: path.join(temp, '.dsh-tavern'), DSH_TAVERN_CLOUD_ARCHIVE_DIR: path.join(temp, 'cli') },
    })
    const status = await cli.cloudArchiveStatus()
    assert.equal(status.supported, true)
    assert.equal(status.host, 'cli')
    assert.equal(status.configured, false)
    await assert.rejects(() => cli.cloudArchiveList(), /请先填写服务器地址和访问令牌/)
    await assert.rejects(() => cli.cloudArchiveStartUpload(), /请先填写服务器地址和访问令牌/)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})

test('CLI host connects with the access token, keeps it out of config/status, and lists through the engine', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'dsht-cloud-connect-'))
  const token = 'test-access-token-do-not-leak'
  const fake = await startFakeCloud(token)
  try {
    const stateDir = path.join(temp, 'state')
    const env = { DSH_TAVERN_RUNTIME_HOST: 'cli', DSH_HOME: path.join(temp, '.dsh-tavern'), DSH_TAVERN_CLOUD_ARCHIVE_DIR: stateDir }
    const handlers = createCloudArchiveHandlers({ sourceRoot: repoRoot, env })
    const connected = await handlers.cloudArchiveConnect({ serverUrl: fake.url, token })
    assert.equal(connected.configured, true)
    assert.equal(connected.setup.status, 'created')
    assert.equal(JSON.stringify(connected).includes(token), false)
    const config = JSON.parse(await readFile(path.join(stateDir, 'config.json'), 'utf8'))
    assert.deepEqual(config, { version: 1, serverUrl: fake.url })
    const secret = JSON.parse(await readFile(path.join(stateDir, 'secret.json'), 'utf8'))
    assert.equal(secret.token, token)
    const status = await handlers.cloudArchiveStatus()
    assert.equal(status.configured, true)
    assert.equal(status.serverUrl, fake.url)
    assert.equal(JSON.stringify(status).includes(token), false)
    const listed = await handlers.cloudArchiveList()
    assert.deepEqual(listed.snapshots, [])
    assert.deepEqual(listed.localBackups, [])
    assert.equal(listed.baseline, null)
  } finally {
    await fake.close()
    await rm(temp, { recursive: true, force: true })
  }
})

test('an active job blocks another start before any helper is launched', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'dsht-cloud-active-'))
  try {
    const stateDir = path.join(temp, 'state')
    await fs.mkdir(stateDir, { recursive: true })
    const env = { DSH_TAVERN_RUNTIME_HOST: 'cli', DSH_HOME: path.join(temp, '.dsh-tavern'), DSH_TAVERN_CLOUD_ARCHIVE_DIR: stateDir }
    await fs.writeFile(path.join(stateDir, 'config.json'), JSON.stringify({ version: 1, serverUrl: 'http://127.0.0.1:9/cloud-save' }))
    await fs.writeFile(path.join(stateDir, 'secret.json'), JSON.stringify({ version: 1, token: 'x' }))
    const now = new Date().toISOString()
    await fs.writeFile(path.join(stateDir, 'job.json'), JSON.stringify({
      version: 1, jobId: '11111111-1111-4111-8111-111111111111', op: 'upload', status: 'running', phase: 'upload',
      createdAt: now, updatedAt: now, helperPid: process.pid, cancellable: true,
    }))
    const handlers = createCloudArchiveHandlers({ sourceRoot: repoRoot, env })
    await assert.rejects(() => handlers.cloudArchiveStartUpload(), /已有云端存档任务正在进行/)
    await assert.rejects(() => handlers.cloudArchiveStartRestore({ sourceKind: 'bogus', snapshotId: 'x' }), /请选择要恢复的存档/)
  } finally {
    await rm(temp, { recursive: true, force: true })
  }
})
