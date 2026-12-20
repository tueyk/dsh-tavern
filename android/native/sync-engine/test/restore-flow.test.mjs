import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createRootSet } from '../lib/bindings.mjs'
import { createVaultRecord, deriveSubkeys, encryptChunk } from '../lib/crypto.mjs'
import { LocalSnapshotStore } from '../lib/local-store.mjs'
import { performRestore } from '../lib/restore-flow.mjs'
import { createPortableManifest } from '../lib/scope.mjs'

const SOURCE = { home: '/home/player', dshHome: '/srv/dsh-tavern', appRoot: '/srv/dsh-tavern/apps/dsh-tavern' }
const TARGET = { home: '/data/data/app/files/t/home', dshHome: '/data/data/app/files/t/home/.dsh-tavern', appRoot: '/data/data/app/files/t/src' }

async function put(root, rel, data) {
  const file = path.join(root, ...rel.split('/'))
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, data)
}

test('cloud restore promotes the pre-restore safety backup; local restore keeps its source backup', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsht-local-flow-'))
  try {
    const src = path.join(root, 'src-dsh')
    await put(src, '.credentials.yaml', 'refs:\n  CRED: "SOURCE_CRED"\n')
    await put(src, 'profile-data/tavern/data/index.json', '{"from":"source"}')
    await put(src, 'profile-data/tavern/data/resources/cards/c.json', '{"name":"source-card"}')
    await put(src, 'profile-data/tavern/storages/workspace.json', JSON.stringify({
      tables: { workspaces: { w: { path: `${SOURCE.home}/Documents/deepseek-harness/default-workspace` } } },
    }))
    const target = path.join(root, 'target-dsh')
    await put(target, '.credentials.yaml', 'refs:\n  CRED: "OLD_CRED"\n')
    await put(target, 'profile-data/tavern/data/index.json', '{"from":"old-target"}')
    await put(target, 'profile-data/tavern/data/old-only.txt', 'old-only-data')

    const { record, vaultKey } = createVaultRecord()
    const keys = deriveSubkeys(record, vaultKey)
    const vaultId = record.vaultId
    const sourceScan = await createPortableManifest({
      dshHome: src, sourceRoots: createRootSet(SOURCE), keys, vaultId,
      snapshotId: '44444444-4444-4444-8444-444444444444', source: 'vps_initial',
    })
    const records = new Map()
    for (const entry of sourceScan.manifest.entries) {
      if (entry.type !== 'file') continue
      for await (const chunk of sourceScan.fileAdapters.get(entry.path)()) {
        const enc = encryptChunk(keys, vaultId, chunk)
        records.set(enc.id, enc.record)
      }
    }

    const localStore = new LocalSnapshotStore(path.join(root, 'local-store'))
    await localStore.init()
    const sourceRoots = createRootSet(TARGET)
    const oldVisible = await localStore.createSnapshot({
      dshHome: target, sourceRoots, keys, vaultId, source: 'local_backup',
    })
    const meta = await localStore.getMeta(oldVisible.meta.id)
    assert.equal(meta.contentDigest, oldVisible.manifest.contentDigest)
    // Plaintext local backups: the credential marker is stored as-is and the manifest is JSON.
    const snapDir = path.join(localStore.root, oldVisible.meta.id)
    const storedFiles = await fs.readdir(path.join(snapDir, 'chunks'))
    let markerStored = false
    for (const name of storedFiles) {
      const bytes = await fs.readFile(path.join(snapDir, 'chunks', name))
      if (bytes.includes(Buffer.from('OLD_CRED'))) markerStored = true
    }
    assert.equal(markerStored, true)
    const localManifest = JSON.parse(await fs.readFile(path.join(snapDir, 'manifest'), 'utf8'))
    assert.equal(localManifest.format, 'dsht-sync-snapshot')
    assert.equal((await localStore.getManifest({ id: oldVisible.meta.id, keys, vaultId })).contentDigest, oldVisible.manifest.contentDigest)

    const cloud = await performRestore({
      targetDshHome: target, targetRoots: sourceRoots, keys, vaultId,
      manifest: sourceScan.manifest, sourceKind: 'cloud', sourceId: 'cloud-1',
      localStore, visibleLocalBackupId: oldVisible.meta.id,
      getChunkRecord: async id => records.get(id) ?? null,
      workDir: path.join(root, 'work-cloud'),
    })
    assert.equal(cloud.status, 'restored')
    assert.notEqual(cloud.visibleLocalBackupId, oldVisible.meta.id)
    assert.equal(cloud.visibleLocalBackupId, cloud.safetyLocalBackupId)
    assert.equal(await localStore.exists(oldVisible.meta.id), false)
    assert.equal(await localStore.exists(cloud.visibleLocalBackupId), true)
    assert.equal((await localStore.listSnapshots()).length, 1)
    assert.equal((await fs.readFile(path.join(target, '.credentials.yaml'), 'utf8')).includes('SOURCE_CRED'), true)
    assert.equal((await fs.readFile(path.join(target, 'profile-data/tavern/data/index.json'), 'utf8')).includes('source'), true)
    await assert.rejects(fs.access(path.join(root, 'work-cloud')))

    // Restoring the same content again is a reported no-op, not a failure.
    const unchanged = await performRestore({
      targetDshHome: target, targetRoots: sourceRoots, keys, vaultId,
      manifest: sourceScan.manifest, sourceKind: 'cloud', sourceId: 'cloud-1',
      localStore, visibleLocalBackupId: cloud.visibleLocalBackupId,
      getChunkRecord: async id => records.get(id) ?? null,
      workDir: path.join(root, 'work-identical'),
    })
    assert.equal(unchanged.status, 'identical')
    assert.equal(unchanged.visibleLocalBackupId, cloud.visibleLocalBackupId)
    assert.equal(await localStore.exists(cloud.visibleLocalBackupId), true)
    assert.equal((await localStore.listSnapshots()).length, 1)
    await assert.rejects(fs.access(path.join(root, 'work-identical')))

    const oldBackupManifest = await localStore.getManifest({ id: cloud.visibleLocalBackupId, keys, vaultId })
    const local = await performRestore({
      targetDshHome: target, targetRoots: sourceRoots, keys, vaultId,
      manifest: oldBackupManifest, sourceKind: 'local', sourceId: cloud.visibleLocalBackupId,
      localStore, visibleLocalBackupId: cloud.visibleLocalBackupId,
      getChunkRecord: async id => localStore.getChunkRecord(cloud.visibleLocalBackupId, id),
      workDir: path.join(root, 'work-local'),
    })
    assert.equal(local.status, 'restored')
    assert.equal(local.visibleLocalBackupId, cloud.visibleLocalBackupId)
    assert.equal(await localStore.exists(cloud.visibleLocalBackupId), true)
    assert.equal((await localStore.listSnapshots()).length, 1)
    assert.equal((await fs.readFile(path.join(target, '.credentials.yaml'), 'utf8')).includes('OLD_CRED'), true)
    assert.equal((await fs.readFile(path.join(target, 'profile-data/tavern/data/old-only.txt'), 'utf8')), 'old-only-data')
    await assert.rejects(fs.access(path.join(root, 'work-local')))
    // Restoring a local backup does not overwrite the visible backup snapshot itself.
    assert.equal((await localStore.getManifest({ id: cloud.visibleLocalBackupId, keys, vaultId })).contentDigest,
      oldBackupManifest.contentDigest)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
