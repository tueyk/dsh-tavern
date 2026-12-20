#!/usr/bin/env node
// Optional live interoperability test: real Node sync-engine CLI <-> real Python sync server.
// Usage: node test/interop-live.mjs <tavern-sync-server-dir>
// Requires python3 on PATH (with the dsht_sync package under the given dir).
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { promises as fs } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import { createRootSet } from '../lib/bindings.mjs'
import { b64url } from '../lib/util.mjs'
import { zstdCompress } from '../lib/sessions.mjs'

const ENGINE = fileURLToPath(new URL('../bin/dsht-sync-engine.mjs', import.meta.url))
const SERVER_DIR = process.argv[2] || process.env.DSHT_SYNC_SERVER_DIR
if (!SERVER_DIR) {
  console.error('usage: node test/interop-live.mjs <tavern-sync-server-dir>')
  process.exit(2)
}
const TOKEN = crypto.randomBytes(24).toString('base64url')

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port
      srv.close(() => resolve(port))
    })
  })
}

function httpGet(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, res => {
      res.resume()
      res.on('end', () => resolve(res.statusCode))
    })
    req.on('error', reject)
    req.setTimeout(1000, () => req.destroy(new Error('timeout')))
  })
}

async function waitForServer(url, child) {
  let lastError
  for (let i = 0; i < 60; i++) {
    if (child.exitCode !== null) throw new Error(`python server exited early (${child.exitCode})`)
    try {
      if (await httpGet(url + '/healthz') === 200) return
    } catch (error) { lastError = error }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw lastError || new Error('server did not start')
}

function runEngine(request, { confirmDecision = () => true } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [ENGINE], { stdio: ['pipe', 'pipe', 'pipe'] })
    const events = []
    const secrets = {}
    let stderr = ''
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      child.kill('SIGKILL')
      reject(new Error(`engine timeout: ${JSON.stringify(events.slice(-5))}`))
    }, 60_000)
    child.stderr.on('data', chunk => { stderr += chunk.toString() })
    const rl = readline.createInterface({ input: child.stdout })
    rl.on('line', line => {
      let msg
      try { msg = JSON.parse(line) } catch { reject(new Error('non-JSON engine output: ' + line.slice(0, 200))); return }
      if (msg.type === 'secret') { secrets[msg.name] = msg.value; return }
      if (msg.type === 'event' && msg.event === 'confirm') {
        events.push(msg)
        const ok = confirmDecision(msg)
        child.stdin.write(JSON.stringify({ type: 'confirm', id: msg.id, ok: Boolean(ok) }) + '\n')
        return
      }
      if (msg.type === 'result') {
        if (done) return
        done = true
        clearTimeout(timer)
        rl.close()
        child.stdin.end()
        if (!msg.ok) {
          const error = new Error(`${msg.error.code}: ${msg.error.message}`)
          error.code = msg.error.code
          error.result = msg
          error.stderr = stderr
          error.events = events
          reject(error)
          return
        }
        resolve({ data: msg.data, events, secrets })
        return
      }
      events.push(msg)
    })
    child.on('error', reject)
    child.stdin.write(JSON.stringify(request) + '\n')
  })
}

async function put(root, rel, data) {
  const file = path.join(root, ...rel.split('/'))
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, data)
}

async function makeSource(root, sourceRoots) {
  const dsh = path.join(root, 'source-vps-dsh')
  await put(dsh, '.credentials.yaml', 'refs:\n  KEY: "SOURCE_CREDENTIAL_MARKER_7Q4Z"\n')
  await put(dsh, 'profiles/tavern/cordis.patch.yml', [
    '- insert:',
    '    - id: image',
    `      name: ${sourceRoots.dshHome}/profile-data/tavern/data/plugins/dsh-tavern-image/.tavern-entry.mjs`,
    '      apiKeyEnv: SOME_KEY',
    '',
  ].join('\n'))
  await put(dsh, 'profile-data/tavern/data/index.json', '{"schemaVersion":1,"chats":[]}')
  await put(dsh, 'profile-data/tavern/data/chats/chat-a/head.json', '{"id":"chat-a"}')
  await put(dsh, 'profile-data/tavern/data/resources/cards/c.json', '{"name":"card-c"}')
  await put(dsh, 'profile-data/tavern/data/resources/worldbooks/w.json', '{"name":"worldbook-w"}')
  await put(dsh, 'profile-data/tavern/data/resources/presets/p.json', '{"name":"preset-p"}')
  await put(dsh, 'profile-data/tavern/data/plugins/plug/.tavern-entry.mjs',
    `import { registerRunningUserPlugin } from "file://${sourceRoots.appRoot}/tavern-plugin/lib/domain/user-plugins.js"\n`)
  await put(dsh, 'profile-data/tavern/data/diagnostics/log.txt', 'excluded')
  await put(dsh, 'profile-data/tavern/data/tmp-uploads/x.txt', 'excluded')
  await put(dsh, 'profile-data/tavern/storages/workspace.json', JSON.stringify({
    global: { defaultWorkspaceId: 'w1' },
    tables: { workspaces: {
      w1: { path: `${sourceRoots.home}/Documents/deepseek-harness/default-workspace`, sessionIds: ['session-test1'] },
      w2: { path: `${sourceRoots.dshHome}/profile-data/tavern/data/resources`, sessionIds: [] },
    } },
  }))
  const cwd = `${sourceRoots.home}/Documents/deepseek-harness/default-workspace`
  const projectKey = (await import('../lib/bindings.mjs')).projectKey(cwd)
  const realSessionDir = path.join(dsh, 'profile-data/tavern/sessions', projectKey, 'session-test1')
  await fs.mkdir(realSessionDir, { recursive: true })
  const header = JSON.stringify({ type: 'session', version: 4, id: 'session-test1', createdAt: 1, cwd, isSeeded: false, delegationDepth: 0 })
  await fs.writeFile(path.join(realSessionDir, 'session.v4.jsonl.zstd'),
    zstdCompress(Buffer.from(`${header}\n{"type":"message","text":"interop-live"}\n`)))
  await fs.writeFile(path.join(realSessionDir, 'session.lock'), '')
  return dsh
}

async function main() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsht-interop-'))
  const port = await freePort()
  const serverConfig = {
    listen_host: '127.0.0.1', listen_port: port, base_path: '/cloud-save',
    data_dir: path.join(root, 'server-data'),
    token_sha256: crypto.createHash('sha256').update(TOKEN).digest('hex'),
    max_snapshots: 10, gc_ttl_seconds: 86400,
  }
  const configPath = path.join(root, 'server-config.json')
  await fs.writeFile(configPath, JSON.stringify(serverConfig))
  const server = spawn('python3', ['-m', 'dsht_sync', '--config', configPath], {
    cwd: SERVER_DIR, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let serverLog = ''
  server.stdout.on('data', chunk => { serverLog += chunk })
  server.stderr.on('data', chunk => { serverLog += chunk })
  try {
    await waitForServer(`http://127.0.0.1:${port}`, server)
    const baseUrl = `http://127.0.0.1:${port}/cloud-save`
    const sourceRoots = { home: '/srv/vps-home', dshHome: '/srv/vps-dsh', appRoot: '/srv/vps-dsh/apps/dsh-tavern' }
    const sourceDsh = await makeSource(root, sourceRoots)
    const targetHome = path.join(root, 'target-home')
    const targetDsh = path.join(targetHome, '.dsh-tavern')
    const targetAppRoot = path.join(root, 'target-app-root')
    const targetRoots = { home: targetHome, dshHome: targetDsh, appRoot: targetAppRoot }
    await put(targetDsh, '.credentials.yaml', 'refs:\n  KEY: "OLD_TARGET_MARKER_5H8X"\n')
    await put(targetDsh, 'profile-data/tavern/data/index.json', '{"from":"old-target"}')
    await put(targetDsh, 'profile-data/tavern/data/old-only.txt', 'old-target-only')
    const localStoreDir = path.join(root, 'local-store')
    const workRoot = path.join(root, 'work')
    let setup
    let recoveryKey
    setup = await runEngine({ op: 'setup', serverUrl: baseUrl, token: TOKEN }, {
      confirmDecision: event => {
        if (event.kind === 'recovery-key') recoveryKey = event.recoveryKey
        return true
      },
    })
    assert.equal(setup.data.status, 'created')
    assert.ok(recoveryKey)
    assert.equal(setup.secrets.vaultKey.length, 43)
    const vaultKey = setup.secrets.vaultKey
    assert.equal(setup.events.some(event => event.event === 'confirm' && event.recoveryKey), true)
    const unlocked = await runEngine({ op: 'unlock', serverUrl: baseUrl, token: TOKEN, recoveryKey })
    assert.equal(unlocked.secrets.vaultKey, vaultKey)

    const upload = await runEngine({
      op: 'upload', serverUrl: baseUrl, token: TOKEN, vaultKey,
      roots: sourceRoots, scanRoot: sourceDsh, source: 'vps_initial',
    })
    assert.equal(upload.data.status, 'uploaded')
    assert.ok(upload.data.uploadedChunks > 0)
    const uploadedId = upload.data.snapshot.id
    let listed = await runEngine({
      op: 'list', serverUrl: baseUrl, token: TOKEN, vaultKey, localStoreDir,
      visibleLocalBackupId: null,
    })
    assert.equal(listed.data.snapshots.length, 1)
    assert.equal(listed.data.snapshots[0].id, uploadedId)
    assert.equal(listed.data.snapshots[0].compatible, true)
    assert.equal(listed.data.snapshots[0].summary.cards, 1)
    assert.equal(listed.data.localBackups.length, 0)

    const restore = await runEngine({
      op: 'restore', serverUrl: baseUrl, token: TOKEN, vaultKey,
      roots: targetRoots, targetDshHome: targetDsh, localStoreDir,
      visibleLocalBackupId: null, sourceKind: 'cloud', snapshotId: uploadedId,
      workRoot, downloadCacheDir: path.join(root, 'download-cache'),
    })
    assert.equal(restore.data.status, 'restored')
    assert.equal(restore.data.visibleLocalBackupId, restore.data.safetyLocalBackupId)
    const restoredCred = await fs.readFile(path.join(targetDsh, '.credentials.yaml'), 'utf8')
    assert.match(restoredCred, /SOURCE_CREDENTIAL_MARKER_7Q4Z/)
    assert.doesNotMatch(restoredCred, /OLD_TARGET_MARKER_5H8X/)
    const restoredCordis = await fs.readFile(path.join(targetDsh, 'profiles/tavern/cordis.patch.yml'), 'utf8')
    assert.ok(restoredCordis.includes(`${targetDsh}/profile-data/tavern/data/plugins/dsh-tavern-image/.tavern-entry.mjs`))
    const restoredWorkspace = JSON.parse(await fs.readFile(path.join(targetDsh, 'profile-data/tavern/storages/workspace.json'), 'utf8'))
    assert.equal(restoredWorkspace.tables.workspaces.w1.path, `${targetHome}/Documents/deepseek-harness/default-workspace`)
    const targetCwd = `${targetHome}/Documents/deepseek-harness/default-workspace`
    const restoredLog = (await import('../lib/sessions.mjs')).zstdDecompress(await fs.readFile(
      path.join(targetDsh, 'profile-data/tavern/sessions',
        (await import('../lib/bindings.mjs')).projectKey(targetCwd), 'session-test1', 'session.v4.jsonl.zstd'),
    )).toString('utf8')
    assert.match(restoredLog, new RegExp(`"cwd":"${targetCwd.replaceAll('/', '\\/')}"`))
    assert.match(restoredLog, /interop-live/)
    await assert.rejects(fs.access(path.join(targetDsh, 'profile-data/tavern/data/diagnostics/log.txt')))
    await assert.rejects(fs.access(path.join(targetDsh, 'profile-data/tavern/data/old-only.txt')))

    const identical = await runEngine({
      op: 'upload', serverUrl: baseUrl, token: TOKEN, vaultKey,
      roots: targetRoots, scanRoot: targetDsh,
    })
    assert.equal(identical.data.status, 'identical')
    assert.equal(identical.data.matched.id, uploadedId)

    const visibleLocalId = restore.data.visibleLocalBackupId
    const localRestore = await runEngine({
      op: 'restore', serverUrl: baseUrl, token: TOKEN, vaultKey,
      roots: targetRoots, targetDshHome: targetDsh, localStoreDir,
      visibleLocalBackupId: visibleLocalId, sourceKind: 'local',
      localBackupId: visibleLocalId, workRoot,
    })
    assert.equal(localRestore.data.status, 'restored')
    assert.equal(localRestore.data.visibleLocalBackupId, visibleLocalId)
    assert.match(await fs.readFile(path.join(targetDsh, '.credentials.yaml'), 'utf8'), /OLD_TARGET_MARKER_5H8X/)
    assert.equal(await fs.readFile(path.join(targetDsh, 'profile-data/tavern/data/old-only.txt'), 'utf8'), 'old-target-only')
    listed = await runEngine({
      op: 'list', serverUrl: baseUrl, token: TOKEN, vaultKey, localStoreDir,
      visibleLocalBackupId: visibleLocalId,
    })
    assert.equal(listed.data.snapshots.length, 1)
    assert.equal(listed.data.localBackups.length, 1)
    assert.equal(listed.data.localBackups[0].id, visibleLocalId)

    // Server at-rest files must not contain plaintext credential or session markers.
    const serverFiles = []
    async function walk(dir) {
      for (const dirent of await fs.readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, dirent.name)
        if (dirent.isDirectory()) await walk(full)
        else serverFiles.push(full)
      }
    }
    await walk(serverConfig.data_dir)
    for (const file of serverFiles) {
      const bytes = await fs.readFile(file)
      for (const marker of ['SOURCE_CREDENTIAL_MARKER_7Q4Z', 'OLD_TARGET_MARKER_5H8X', 'interop-live']) {
        assert.equal(bytes.includes(Buffer.from(marker)), false, `${file} contains ${marker}`)
      }
    }
    console.log(JSON.stringify({
      ok: true, uploadedId, visibleLocalId, serverFilesChecked: serverFiles.length,
      vaultId: setup.data.vault.vaultId,
    }))
  } catch (error) {
    console.error('INTEGRATION FAILED:', error?.message || error)
    if (error?.stderr) console.error('engine stderr:', error.stderr)
    console.error('server log tail:', serverLog.slice(-2000))
    process.exitCode = 1
  } finally {
    server.kill('SIGTERM')
    await new Promise(resolve => setTimeout(resolve, 300))
    if (server.exitCode === null) server.kill('SIGKILL')
    await fs.rm(root, { recursive: true, force: true })
  }
}

main()
