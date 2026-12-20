import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createRootSet, encodeDshSegment, projectKey } from '../lib/bindings.mjs'
import { chunkIdFor } from '../lib/crypto.mjs'
import { rewriteSessionLog, zstdCompress, zstdDecompress } from '../lib/sessions.mjs'
import { createPortableManifest, scanPortableTree } from '../lib/scope.mjs'

const ROOTS = {
  home: '/home/player',
  dshHome: '/srv/dsh-tavern',
  appRoot: '/srv/dsh-tavern/apps/dsh-tavern',
}
const TARGET_ROOTS = {
  home: '/data/data/app/files/t/home',
  dshHome: '/data/data/app/files/t/home/.dsh-tavern',
  appRoot: '/data/data/app/files/t/src',
}
const KEYS = {
  chunkIdKey: crypto.randomBytes(32),
  chunkEncKey: crypto.randomBytes(32),
  manifestKey: crypto.randomBytes(32),
}

async function put(root, rel, data) {
  const file = path.join(root, ...rel.split('/'))
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, data)
}

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsht-scope-'))
  const dsh = path.join(root, 'real-dsh')
  await put(dsh, '.credentials.yaml', 'version: 1\nrefs:\n  TEST_KEY: fake\n')
  await put(dsh, '.env', 'TEST_ENV=1\n')
  await put(dsh, 'profiles/tavern/cordis.patch.yml', [
    '- insert:',
    '    - id: image',
    '      name: /srv/dsh-tavern/profile-data/tavern/data/plugins/dsh-tavern-image/.tavern-entry.mjs',
    '      apiKeyEnv: SOME_KEY',
    '',
  ].join('\n'))
  await put(dsh, 'profile-data/tavern/data/index.json', '{"schemaVersion":1,"chats":[]}')
  await put(dsh, 'profile-data/tavern/data/chats/chat-a/head.json', '{"id":"chat-a"}')
  await put(dsh, 'profile-data/tavern/data/resources/cards/a.json', 'card-a')
  await put(dsh, 'profile-data/tavern/data/resources/worldbooks/w.json', 'worldbook-w')
  await put(dsh, 'profile-data/tavern/data/resources/presets/p.json', 'preset-p')
  await put(dsh, 'profile-data/tavern/data/plugins/plug/.tavern-entry.mjs',
    'import { registerRunningUserPlugin } from "file:///srv/dsh-tavern/apps/dsh-tavern/tavern-plugin/lib/domain/user-plugins.js"\n')
  await put(dsh, 'profile-data/tavern/data/tmp-uploads/tmp', 'exclude me')
  await put(dsh, 'profile-data/tavern/data/diagnostics/log', 'exclude me')
  await put(dsh, 'profile-data/tavern/data/.conversation-locks/lock', 'exclude me')
  await put(dsh, 'profile-data/tavern/data/update-diagnostics.jsonl', 'exclude me')
  await put(dsh, 'profile-data/tavern/data/image-cache/keep.png', 'user-visible cache output')
  await put(dsh, 'profile-data/tavern/storages/workspace.json', JSON.stringify({
    global: { defaultWorkspaceId: 'w1' },
    tables: {
      workspaces: {
        w1: { path: '/home/player/Documents/deepseek-harness/default-workspace', sessionIds: ['session-test1'] },
        w2: { path: '/srv/dsh-tavern/profile-data/tavern/data/resources', sessionIds: [] },
      },
    },
  }))
  await put(dsh, 'profile-data/tavern/storages/session_projcache/cache.json', 'exclude me')
  const cwd = '/home/player/Documents/deepseek-harness/default-workspace'
  const sessionDir = path.join(dsh, 'profile-data/tavern/sessions', projectKey(cwd), 'session-test1')
  await fs.mkdir(sessionDir, { recursive: true })
  const header = JSON.stringify({ type: 'session', version: 4, id: 'session-test1', createdAt: 1, cwd, isSeeded: false, delegationDepth: 0 })
  const logText = `${header}\n{"type":"message","text":"hello"}\n{"type":"message","text":"still here"}\n`
  await fs.writeFile(path.join(sessionDir, 'session.v4.jsonl.zstd'), zstdCompress(Buffer.from(logText)))
  await fs.writeFile(path.join(sessionDir, 'session.lock'), '')
  await put(dsh, 'attachments/v1/attachment.txt', 'attachment-data')
  return { root, dsh }
}

test('portable scan includes whitelisted user data and credentials, excludes runtime junk', async () => {
  const { root, dsh } = await fixture()
  try {
    const scanned = await createPortableManifest({
      dshHome: dsh, sourceRoots: createRootSet(ROOTS), keys: KEYS,
      vaultId: 'vault-test', snapshotId: 'snapshot-test', source: 'vps_initial',
    })
    const paths = new Set(scanned.entries.map(entry => entry.path))
    for (const expected of [
      '.credentials.yaml', '.env', 'profiles/tavern/cordis.patch.yml',
      'profile-data/tavern/data/chats/chat-a/head.json',
      'profile-data/tavern/data/image-cache/keep.png',
      'profile-data/tavern/data/plugins/plug/.tavern-entry.mjs',
      'profile-data/tavern/storages/workspace.json',
      'profile-data/tavern/sessions/@session/session-test1/session.v4.jsonl.zstd',
      'attachments/v1/attachment.txt',
    ]) assert.ok(paths.has(expected), `missing ${expected}`)
    for (const rel of [
      'profile-data/tavern/data/tmp-uploads/tmp', 'profile-data/tavern/data/diagnostics/log',
      'profile-data/tavern/data/.conversation-locks/lock', 'profile-data/tavern/data/update-diagnostics.jsonl',
      'profile-data/tavern/storages/session_projcache/cache.json',
    ]) assert.ok(!paths.has(rel), `unexpected ${rel}`)
    assert.ok(!paths.has('profile-data/tavern/sessions/@session/session-test1/session.lock'))
    const manifest = scanned.manifest
    assert.equal(manifest.summary.cards, 1)
    assert.equal(manifest.summary.worldbooks, 1)
    assert.equal(manifest.summary.presets, 1)
    assert.equal(manifest.summary.plugins, 1)
    assert.equal(manifest.summary.chats, 1)
    for (const entry of scanned.entries.filter(e => e.type === 'file')) {
      const chunks = []
      for await (const chunk of scanned.fileAdapters.get(entry.path)()) chunks.push(chunk)
      const ids = chunks.map(c => chunkIdFor(KEYS, c))
      assert.deepEqual(ids, entry.chunkIds)
      assert.equal(chunks.reduce((sum, c) => sum + c.length, 0), entry.size)
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('normalized views remove source roots and materialize for another device', async () => {
  const { root, dsh } = await fixture()
  try {
    const scanned = await scanPortableTree({ dshHome: dsh, sourceRoots: createRootSet(ROOTS), keys: KEYS })
    const readChunks = async rel => {
      const parts = []
      for await (const chunk of scanned.fileAdapters.get(rel)()) parts.push(chunk)
      return Buffer.concat(parts)
    }
    const entry = (await readChunks('profile-data/tavern/data/plugins/plug/.tavern-entry.mjs')).toString('utf8')
    assert.match(entry, /file:\/\/\$\{APP_ROOT\}\/tavern-plugin/)
    assert.ok(!entry.includes('/srv/dsh-tavern'))
    const cordis = (await readChunks('profiles/tavern/cordis.patch.yml')).toString('utf8')
    assert.ok(cordis.includes('${DSH_HOME}/profile-data/tavern/data/plugins/dsh-tavern-image/.tavern-entry.mjs'))
    assert.ok(cordis.includes('apiKeyEnv: SOME_KEY'))
    const workspace = JSON.parse((await readChunks('profile-data/tavern/storages/workspace.json')).toString('utf8'))
    assert.equal(workspace.tables.workspaces.w1.path, '${HOME}/Documents/deepseek-harness/default-workspace')
    assert.equal(workspace.tables.workspaces.w2.path, '${DSH_HOME}/profile-data/tavern/data/resources')

    const logRel = 'profile-data/tavern/sessions/@session/session-test1/session.v4.jsonl.zstd'
    const normalizedLog = await readChunks(logRel)
    const normalizedText = zstdDecompress(normalizedLog).toString('utf8')
    assert.match(normalizedText, /"cwd":"\$\{HOME\}\/Documents\/deepseek-harness\/default-workspace"/)
    const target = createRootSet(TARGET_ROOTS)
    const restoredLog = rewriteSessionLog(normalizedLog, { zstd: true, mode: 'decode', rootSet: target })
    const targetCwd = `${TARGET_ROOTS.home}/Documents/deepseek-harness/default-workspace`
    assert.equal(projectKey(targetCwd).startsWith('--data-data-app'), true)
    const restoredText = zstdDecompress(restoredLog).toString('utf8')
    assert.match(restoredText, new RegExp(`"cwd":"${targetCwd.replaceAll('/', '\\/')}"`))
    assert.match(restoredText, /still here/)
    assert.equal(restoredLog.equals(normalizedLog), false)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('manifest creation is stable across scans', async () => {
  const { root, dsh } = await fixture()
  try {
    const source = createRootSet(ROOTS)
    const a = await createPortableManifest({
      dshHome: dsh, sourceRoots: source, keys: KEYS, vaultId: 'v1', snapshotId: 's1',
      source: 'vps_initial', producer: { appVersionCode: 18 }, compat: {},
    })
    const b = await createPortableManifest({
      dshHome: dsh, sourceRoots: source, keys: KEYS, vaultId: 'v1', snapshotId: 's2',
      source: 'phone_upload', producer: {}, compat: { dataSchemaVersion: 1 }, createdAtClient: '2000-01-01T00:00:00.000Z',
    })
    assert.equal(a.manifest.contentDigest, b.manifest.contentDigest)
    assert.equal(a.manifest.vaultId, 'v1')
    assert.equal(a.manifest.snapshotId, 's1')
    assert.notEqual(a.manifest.snapshotId, b.manifest.snapshotId)
    assert.deepEqual(a.manifest.summary, b.manifest.summary)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('missing DSH home yields an empty diagnostic scan', async () => {
  const scanned = await scanPortableTree({
    dshHome: path.join(os.tmpdir(), 'dsht-does-not-exist-' + crypto.randomUUID()),
    sourceRoots: createRootSet(ROOTS), keys: KEYS,
  })
  assert.equal(scanned.entries.length, 0)
  assert.equal(scanned.diagnostics.missingDshHome, true)
})
