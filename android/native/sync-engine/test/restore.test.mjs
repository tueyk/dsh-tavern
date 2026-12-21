import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createRootSet, projectKey } from '../lib/bindings.mjs'
import { createVaultRecord, deriveSubkeys, encryptChunk } from '../lib/crypto.mjs'
import { SyncError } from '../lib/errors.mjs'
import { createPortableManifest } from '../lib/scope.mjs'
import { zstdDecompress } from '../lib/sessions.mjs'
import { splitZstdFrames } from './zstd-frames.mjs'
import {
  MANAGED_ROOTS, applyStagedTree, assertManifestCompatible, collectReusableChunks,
  recoverInterruptedApply, stageRestore,
} from '../lib/restore.mjs'

const SOURCE = {
  home: '/home/player',
  dshHome: '/srv/dsh-tavern',
  appRoot: '/srv/dsh-tavern/apps/dsh-tavern',
}
const TARGET = {
  home: '/data/data/app/files/t/home',
  dshHome: '/data/data/app/files/t/home/.dsh-tavern',
  appRoot: '/data/data/app/files/t/src',
}
const TARGET_CWD = `${TARGET.home}/Documents/deepseek-harness/default-workspace`
const SOURCE_CWD = `${SOURCE.home}/Documents/deepseek-harness/default-workspace`

async function put(root, rel, data) {
  const file = path.join(root, ...rel.split('/'))
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, data)
}

async function makeSource(root) {
  const dsh = path.join(root, 'source-dsh')
  await put(dsh, '.credentials.yaml', 'refs:\n  REGRESSION_KEY: "credential-value"\n')
  await put(dsh, '.env', 'FOO=bar\n')
  await put(dsh, 'profiles/tavern/cordis.patch.yml', [
    '- insert:',
    '    - id: image',
    '      name: /srv/dsh-tavern/profile-data/tavern/data/plugins/dsh-tavern-image/.tavern-entry.mjs',
    '      apiKeyEnv: SOME_KEY',
    '',
  ].join('\n'))
  await put(dsh, 'profile-data/tavern/data/index.json', '{"schemaVersion":1,"chats":[]}')
  await put(dsh, 'profile-data/tavern/data/chats/chat-a/head.json', '{"id":"chat-a"}')
  await put(dsh, 'profile-data/tavern/data/resources/cards/a.json', '{"name":"card-a"}')
  await put(dsh, 'profile-data/tavern/data/resources/worldbooks/w.json', '{"name":"worldbook-w"}')
  await put(dsh, 'profile-data/tavern/data/resources/presets/p.json', '{"name":"preset-p"}')
  await put(dsh, 'profile-data/tavern/data/plugins/plug/.tavern-entry.mjs',
    'import { registerRunningUserPlugin } from "file:///srv/dsh-tavern/apps/dsh-tavern/tavern-plugin/lib/domain/user-plugins.js"\n')
  await put(dsh, 'profile-data/tavern/data/assets/empty.bin', Buffer.alloc(0))
  const binary = Buffer.alloc(3 * 1024 * 1024 + 99)
  let x = 0x31415926
  for (let i = 0; i < binary.length; i++) {
    x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0
    binary[i] = x & 0xff
  }
  await put(dsh, 'profile-data/tavern/data/assets/big.bin', binary)
  await put(dsh, 'profile-data/tavern/data/tmp-uploads/junk', 'no')
  await put(dsh, 'profile-data/tavern/data/diagnostics/junk.log', 'no')
  await put(dsh, 'profile-data/tavern/storages/workspace.json', JSON.stringify({
    global: { defaultWorkspaceId: 'w1' },
    tables: {
      workspaces: {
        w1: { path: SOURCE_CWD, sessionIds: ['session-test1'] },
        w2: { path: '/srv/dsh-tavern/profile-data/tavern/data/resources', sessionIds: [] },
      },
    },
  }))
  await put(dsh, 'profile-data/tavern/storages/session_projcache/junk.json', 'no')
  const sessionDir = path.join(dsh, 'profile-data/tavern/sessions', projectKey(SOURCE_CWD), 'session-test1')
  await fs.mkdir(sessionDir, { recursive: true })
  const header = JSON.stringify({ type: 'session', version: 4, id: 'session-test1', createdAt: 1, cwd: SOURCE_CWD, isSeeded: false, delegationDepth: 0 })
  const logText = `${header}\n{"type":"message","text":"hello"}\n{"type":"message","text":"still here"}\n`
  const { zstdCompress } = await import('../lib/sessions.mjs')
  await fs.writeFile(path.join(sessionDir, 'session.v4.jsonl.zstd'), zstdCompress(Buffer.from(logText)))
  await fs.writeFile(path.join(sessionDir, 'session.lock'), '')
  await put(dsh, 'attachments/v1/attachment.txt', 'attachment-data')
  return { dsh, binary }
}

async function makeTarget(root) {
  const dsh = path.join(root, 'target-dsh')
  await put(dsh, '.credentials.yaml', 'refs:\n  OLD_KEY: "old"\n')
  await put(dsh, 'profile-data/tavern/data/index.json', '{"old":true}')
  await put(dsh, 'profile-data/tavern/data/diagnostics/old.log', 'old junk')
  await put(dsh, 'profiles/tavern/package.json', '{"name":"program-file-must-survive"}')
  await put(dsh, 'src/keep.txt', 'program-file-must-survive')
  return { dsh }
}

async function makeFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsht-restore-'))
  const src = await makeSource(root)
  const target = await makeTarget(root)
  const vaultRecord = createVaultRecord()
  const keys = deriveSubkeys(vaultRecord.record, vaultRecord.vaultKey)
  const vaultId = vaultRecord.record.vaultId
  const sourceManifest = await createPortableManifest({
    dshHome: src.dsh, sourceRoots: createRootSet(SOURCE), keys, vaultId,
    snapshotId: '11111111-1111-4111-8111-111111111111', source: 'vps_initial',
  })
  const records = new Map()
  for (const entry of sourceManifest.entries) {
    if (entry.type !== 'file') continue
    for await (const chunk of sourceManifest.fileAdapters.get(entry.path)()) {
      const encrypted = encryptChunk(keys, vaultId, chunk)
      records.set(encrypted.id, encrypted.record)
    }
  }
  return {
    root, src, target, vaultRecord, keys, vaultId, sourceManifest, records,
  }
}

async function cleanup(root) {
  await fs.rm(root, { recursive: true, force: true })
}

async function stageAndApply(fx) {
  const staging = path.join(fx.root, 'staging')
  const stagingResult = await stageRestore({
    manifest: fx.sourceManifest.manifest,
    targetRoots: createRootSet(TARGET),
    targetDshHome: fx.target.dsh,
    stagingDir: staging,
    keys: fx.keys,
    vaultId: fx.vaultId,
    getChunkRecord: async id => fx.records.get(id) ?? null,
  })
  const journal = path.join(fx.root, 'state', 'journal.json')
  const rollback = path.join(fx.root, 'state', 'rollback')
  await applyStagedTree({
    targetDshHome: fx.target.dsh, stagingDir: staging,
    journalPath: journal, rollbackDir: rollback,
  })
  return { staging, stagingResult, journal, rollback }
}

test('stageRestore materializes path bindings and sessions, then apply replaces only managed roots', async () => {
  const fx = await makeFixture()
  try {
    const staging = path.join(fx.root, 'staging')
    const progress = []
    const staged = await stageRestore({
      manifest: fx.sourceManifest.manifest,
      targetRoots: createRootSet(TARGET), targetDshHome: fx.target.dsh, stagingDir: staging,
      keys: fx.keys, vaultId: fx.vaultId, getChunkRecord: async id => fx.records.get(id) ?? null,
      onProgress: event => progress.push(event),
    })
    const stagingEvents = progress.filter(event => event.phase === 'staging')
    assert.ok(stagingEvents.length >= 2)
    assert.equal(stagingEvents[0].done, 0)
    assert.ok(stagingEvents[0].total > 0)
    assert.equal(stagingEvents.at(-1).done, stagingEvents.at(-1).total)
    assert.ok(stagingEvents.at(-1).bytes > 0)
    assert.ok(progress.some(event => event.phase === 'staged'))
    assert.ok(staged.files > 0)
    assert.equal((await fs.readFile(path.join(staging, '.credentials.yaml'), 'utf8')).includes('credential-value'), true)
    const cordis = await fs.readFile(path.join(staging, 'profiles/tavern/cordis.patch.yml'), 'utf8')
    assert.ok(cordis.includes(`${TARGET.dshHome}/profile-data/tavern/data/plugins/dsh-tavern-image/.tavern-entry.mjs`))
    assert.ok(!cordis.includes('/srv/dsh-tavern'))
    const pluginEntry = await fs.readFile(path.join(staging, 'profile-data/tavern/data/plugins/plug/.tavern-entry.mjs'), 'utf8')
    assert.ok(pluginEntry.includes(`file://${TARGET.appRoot}/tavern-plugin/lib/domain/user-plugins.js`))
    const workspace = JSON.parse(await fs.readFile(path.join(staging, 'profile-data/tavern/storages/workspace.json'), 'utf8'))
    assert.equal(workspace.tables.workspaces.w1.path, TARGET_CWD)
    assert.equal(workspace.tables.workspaces.w2.path, `${TARGET.dshHome}/profile-data/tavern/data/resources`)
    assert.deepEqual(await fs.readFile(path.join(staging, 'profile-data/tavern/data/assets/big.bin')), fx.src.binary)
    assert.equal((await fs.stat(path.join(staging, 'profile-data/tavern/data/assets/empty.bin'))).size, 0)
    const targetSessionDir = path.join(staging, 'profile-data/tavern/sessions', projectKey(TARGET_CWD), 'session-test1')
    const stagedLog = await fs.readFile(path.join(targetSessionDir, 'session.v4.jsonl.zstd'))
    const stagedFrames = splitZstdFrames(stagedLog)
    assert.equal(stagedFrames.length, 2, '恢复后的会话日志应为 header 帧加事件帧')
    const stagedHeader = zstdDecompress(stagedFrames[0]).toString('utf8')
    assert.equal(stagedHeader.indexOf('\n'), stagedHeader.length - 1, '第一帧必须恰好是一行 header')
    const log = zstdDecompress(stagedLog).toString('utf8')
    assert.match(log, new RegExp(`"cwd":"${TARGET_CWD.replaceAll('/', '\\/')}"`))
    assert.ok(log.includes('still here'))
    await assert.rejects(fs.access(path.join(staging, 'profile-data/tavern/data/tmp-uploads/junk')))
    await assert.rejects(fs.access(path.join(targetSessionDir, 'session.lock')))
    // Staging must not have touched the target.
    assert.equal((await fs.readFile(path.join(fx.target.dsh, '.credentials.yaml'), 'utf8')).includes('OLD_KEY'), true)

    const stagedResult = await applyStagedTree({
      targetDshHome: fx.target.dsh, stagingDir: staging,
      journalPath: path.join(fx.root, 'state', 'journal.json'),
      rollbackDir: path.join(fx.root, 'state', 'rollback'),
    })
    assert.equal(stagedResult.applied, true)
    assert.equal((await fs.readFile(path.join(fx.target.dsh, '.credentials.yaml'), 'utf8')).includes('credential-value'), true)
    assert.doesNotMatch(await fs.readFile(path.join(fx.target.dsh, '.credentials.yaml'), 'utf8'), /OLD_KEY/)
    await assert.rejects(fs.access(path.join(fx.target.dsh, 'profile-data/tavern/data/diagnostics/old.log')))
    assert.equal((await fs.readFile(path.join(fx.target.dsh, 'profiles/tavern/package.json'), 'utf8')).includes('must-survive'), true)
    assert.equal((await fs.readFile(path.join(fx.target.dsh, 'src/keep.txt'), 'utf8')).includes('must-survive'), true)
    await assert.rejects(fs.access(path.join(fx.root, 'state', 'journal.json')))
    await assert.rejects(fs.access(path.join(fx.root, 'state', 'rollback')))

    // Re-scanning restored data with target roots produces the same logical digest.
    const rescanned = await createPortableManifest({
      dshHome: fx.target.dsh, sourceRoots: createRootSet(TARGET), keys: fx.keys, vaultId: fx.vaultId,
      snapshotId: '22222222-2222-4222-8222-222222222222', source: 'phone_upload',
    })
    assert.equal(rescanned.manifest.contentDigest, fx.sourceManifest.manifest.contentDigest)
    assert.deepEqual(rescanned.manifest.entries, fx.sourceManifest.manifest.entries)
  } finally {
    await cleanup(fx.root)
  }
})

test('local current data can supply every reusable chunk without fetching encrypted records', async () => {
  const fx = await makeFixture()
  try {
    await stageAndApply(fx)
    const targetManifest = await createPortableManifest({
      dshHome: fx.target.dsh, sourceRoots: createRootSet(TARGET), keys: fx.keys, vaultId: fx.vaultId,
      snapshotId: '33333333-3333-4333-8333-333333333333', source: 'phone_upload',
    })
    const needed = new Set(targetManifest.manifest.entries
      .filter(entry => entry.type === 'file').flatMap(entry => entry.chunkIds))
    const reuseDir = path.join(fx.root, 'reuse')
    const reused = await collectReusableChunks({
      dshHome: fx.target.dsh, roots: createRootSet(TARGET), keys: fx.keys, neededIds: needed, reuseDir,
    })
    assert.equal(reused.count, needed.size)
    const staging2 = path.join(fx.root, 'staging2')
    const staged = await stageRestore({
      manifest: targetManifest.manifest, targetRoots: createRootSet(TARGET),
      targetDshHome: fx.target.dsh, stagingDir: staging2, keys: fx.keys, vaultId: fx.vaultId,
      getChunkRecord: async () => { throw new Error('must not fetch chunks that exist locally') },
      reuseDir,
    })
    assert.equal(staged.files, targetManifest.manifest.entries.filter(entry => entry.type === 'file').length)
  } finally {
    await cleanup(fx.root)
  }
})

test('compatibility failures happen before target or staging is written', async () => {
  const fx = await makeFixture()
  try {
    const bad = structuredClone(fx.sourceManifest.manifest)
    bad.compat.dataSchemaVersion = 99
    const staging = path.join(fx.root, 'staging-bad')
    await assert.rejects(stageRestore({
      manifest: bad, targetRoots: createRootSet(TARGET), targetDshHome: fx.target.dsh,
      stagingDir: staging, keys: fx.keys, vaultId: fx.vaultId, getChunkRecord: async () => null,
    }), error => error instanceof SyncError && error.code === 'INCOMPATIBLE_ARCHIVE')
    await assert.rejects(fs.access(staging))
    await assert.rejects(async () => assertManifestCompatible({ ...bad, formatVersion: 99 }), error => error.code === 'INCOMPATIBLE_ARCHIVE')
    const newerEngine = structuredClone(fx.sourceManifest.manifest)
    newerEngine.compat.minEngineVersion = '99.0.0'
    await assert.rejects(async () => assertManifestCompatible(newerEngine), error => error.code === 'INCOMPATIBLE_ARCHIVE')
    assert.equal((await fs.readFile(path.join(fx.target.dsh, '.credentials.yaml'), 'utf8')).includes('OLD_KEY'), true)
  } finally {
    await cleanup(fx.root)
  }
})

test('tampered or missing chunks are rejected while staging', async () => {
  const fx = await makeFixture()
  try {
    const firstId = [...fx.records.keys()][0]
    const badRecords = new Map(fx.records)
    const tampered = Buffer.from(badRecords.get(firstId))
    tampered[tampered.length - 1] ^= 0xff
    badRecords.set(firstId, tampered)
    const staging = path.join(fx.root, 'staging-tampered')
    await assert.rejects(stageRestore({
      manifest: fx.sourceManifest.manifest, targetRoots: createRootSet(TARGET),
      targetDshHome: fx.target.dsh, stagingDir: staging, keys: fx.keys, vaultId: fx.vaultId,
      getChunkRecord: async id => badRecords.get(id) ?? null,
    }), error => error.code === 'CHUNK_ID_MISMATCH')
    assert.equal((await fs.readFile(path.join(fx.target.dsh, '.credentials.yaml'), 'utf8')).includes('OLD_KEY'), true)
    const stagingMissing = path.join(fx.root, 'staging-missing')
    await assert.rejects(stageRestore({
      manifest: fx.sourceManifest.manifest, targetRoots: createRootSet(TARGET),
      targetDshHome: fx.target.dsh, stagingDir: stagingMissing, keys: fx.keys, vaultId: fx.vaultId,
      getChunkRecord: async id => id === firstId ? null : fx.records.get(id),
    }), error => error.code === 'CHUNK_DOWNLOAD_MISSING')
  } finally {
    await cleanup(fx.root)
  }
})

test('interrupted apply can be rolled back from its journal at startup', async () => {
  const fx = await makeFixture()
  try {
    const staging = path.join(fx.root, 'staging-crash')
    await stageRestore({
      manifest: fx.sourceManifest.manifest, targetRoots: createRootSet(TARGET),
      targetDshHome: fx.target.dsh, stagingDir: staging, keys: fx.keys, vaultId: fx.vaultId,
      getChunkRecord: async id => fx.records.get(id) ?? null,
    })
    const stateDir = path.join(fx.root, 'state-crash')
    const rollbackDir = path.join(stateDir, 'rollback')
    const journalPath = path.join(stateDir, 'journal.json')
    await fs.mkdir(rollbackDir, { recursive: true })
    const existed = {}
    for (let i = 0; i < MANAGED_ROOTS.length; i++) {
      const root = MANAGED_ROOTS[i]
      const target = path.join(fx.target.dsh, root)
      existed[root] = Boolean(await fs.access(target).then(() => true, () => false))
      if (existed[root]) await fs.rename(target, path.join(rollbackDir, String(i).padStart(2, '0')))
    }
    // Simulate a crash after installing the new credentials file.
    await fs.mkdir(path.dirname(path.join(fx.target.dsh, '.credentials.yaml')), { recursive: true })
    await fs.rename(path.join(staging, '.credentials.yaml'), path.join(fx.target.dsh, '.credentials.yaml'))
    await fs.writeFile(journalPath, JSON.stringify({
      version: 1, jobId: 'crash-test', state: 'applying', targetRoot: fx.target.dsh,
      stagingRoot: staging, rollbackDir, roots: [...MANAGED_ROOTS], existed,
      startedAt: new Date().toISOString(),
    }))
    const result = await recoverInterruptedApply({ journalPath })
    assert.equal(result.recovered, true)
    assert.equal(result.action, 'rollback')
    assert.equal((await fs.readFile(path.join(fx.target.dsh, '.credentials.yaml'), 'utf8')).includes('OLD_KEY'), true)
    assert.equal((await fs.readFile(path.join(fx.target.dsh, 'profile-data/tavern/data/index.json'), 'utf8')).includes('"old":true'), true)
    await assert.rejects(fs.access(rollbackDir))
    await assert.rejects(fs.access(journalPath))
    // Re-running recovery is a no-op.
    assert.deepEqual(await recoverInterruptedApply({ journalPath }), { recovered: false, state: null })
  } finally {
    await cleanup(fx.root)
  }
})

test('committed journal only finishes cleanup and keeps new data', async () => {
  const fx = await makeFixture()
  try {
    const staging = path.join(fx.root, 'staging-committed')
    await stageRestore({
      manifest: fx.sourceManifest.manifest, targetRoots: createRootSet(TARGET),
      targetDshHome: fx.target.dsh, stagingDir: staging, keys: fx.keys, vaultId: fx.vaultId,
      getChunkRecord: async id => fx.records.get(id) ?? null,
    })
    const stateDir = path.join(fx.root, 'state-committed')
    const rollbackDir = path.join(stateDir, 'rollback')
    const journalPath = path.join(stateDir, 'journal.json')
    await fs.mkdir(rollbackDir, { recursive: true })
    await fs.writeFile(path.join(rollbackDir, 'leftover'), 'old')
    await fs.writeFile(path.join(fx.target.dsh, '.credentials.yaml'), 'new-data')
    const existed = Object.fromEntries(MANAGED_ROOTS.map(root => [root, false]))
    await fs.writeFile(journalPath, JSON.stringify({
      version: 1, jobId: 'cleanup-test', state: 'committed', targetRoot: fx.target.dsh,
      stagingRoot: staging, rollbackDir, roots: [...MANAGED_ROOTS], existed,
      startedAt: new Date().toISOString(),
    }))
    const result = await recoverInterruptedApply({ journalPath })
    assert.equal(result.action, 'cleanup')
    assert.equal(await fs.readFile(path.join(fx.target.dsh, '.credentials.yaml'), 'utf8'), 'new-data')
    await assert.rejects(fs.access(rollbackDir))
    await assert.rejects(fs.access(journalPath))
  } finally {
    await cleanup(fx.root)
  }
})
