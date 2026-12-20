import crypto from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { decryptManifest, encryptChunk, encryptManifest, chunkIdFor } from './crypto.mjs'
import { fail } from './errors.mjs'
import { validateManifestShape } from './manifest.mjs'
import { createPortableManifest } from './scope.mjs'
import { pathExists } from './util.mjs'

const LOCAL_ID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

function validateLocalId(id) {
  if (typeof id !== 'string' || !LOCAL_ID_RE.test(id)) fail('LOCAL_SNAPSHOT_INVALID', '本机快照 ID 格式无效')
  return id
}

/**
 * Self-contained encrypted local snapshots under app-private storage. Each snapshot has its own
 * encrypted chunks and encrypted manifest plus a small plaintext meta.json (counts/time only).
 */
export class LocalSnapshotStore {
  constructor(rootDir) {
    this.root = path.resolve(rootDir)
  }

  _dir(id) {
    return path.join(this.root, validateLocalId(id))
  }

  async init() {
    await fs.mkdir(this.root, { recursive: true, mode: 0o700 })
  }

  async createSnapshot({
    dshHome, sourceRoots, keys, vaultId, snapshotId = crypto.randomUUID(),
    source = 'local_backup', producer = {}, compat = {}, onProgress = () => {},
  }) {
    validateLocalId(snapshotId)
    await this.init()
    const finalDir = this._dir(snapshotId)
    if (await pathExists(finalDir)) fail('LOCAL_SNAPSHOT_EXISTS', '本机快照已存在')
    const tmpDir = path.join(this.root, `.tmp-${snapshotId}-${crypto.randomBytes(4).toString('hex')}`)
    const chunksDir = path.join(tmpDir, 'chunks')
    await fs.mkdir(chunksDir, { recursive: true, mode: 0o700 })
    try {
      onProgress({ phase: 'scan', done: 0, total: 1 })
      const scan = await createPortableManifest({
        dshHome, sourceRoots, keys, vaultId, snapshotId, source, producer, compat,
      })
      onProgress({ phase: 'scan', done: 1, total: 1 })
      const written = new Set()
      for (const entry of scan.manifest.entries) {
        if (entry.type !== 'file') continue
        const adapter = scan.fileAdapters.get(entry.path)
        if (!adapter) fail('LOCAL_SNAPSHOT_FAILED', `找不到文件适配器：${entry.path}`)
        let index = 0
        for await (const chunk of adapter()) {
          const id = chunkIdFor(keys, chunk)
          if (entry.chunkIds[index] !== id) fail('SNAPSHOT_CHANGED', `生成本机快照时文件发生变化：${entry.path}`)
          index++
          if (written.has(id)) continue
          const recordPath = path.join(chunksDir, id)
          if (!(await pathExists(recordPath))) {
            const encrypted = encryptChunk(keys, vaultId, chunk)
            if (encrypted.id !== id) fail('LOCAL_SNAPSHOT_FAILED', '本机快照块 ID 不一致')
            await fs.writeFile(recordPath, encrypted.record, { mode: 0o600 })
          }
          written.add(id)
        }
        if (index !== entry.chunkIds.length) fail('SNAPSHOT_CHANGED', `生成本机快照时文件发生变化：${entry.path}`)
        onProgress({ phase: 'encrypt', done: written.size, total: null })
      }
      const encrypted = encryptManifest(keys, vaultId, snapshotId, scan.manifest)
      await fs.writeFile(path.join(tmpDir, 'manifest'), encrypted.bytes, { mode: 0o600 })
      const meta = {
        version: 1,
        id: snapshotId,
        createdAt: new Date().toISOString(),
        source,
        manifestSha256: encrypted.sha256,
        manifestSize: encrypted.bytes.length,
        contentDigest: scan.manifest.contentDigest,
        summary: scan.manifest.summary,
      }
      await fs.writeFile(path.join(tmpDir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n', { mode: 0o600 })
      await fs.rename(tmpDir, finalDir)
      return { meta, manifest: scan.manifest }
    } catch (error) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
      throw error
    }
  }

  async getMeta(id) {
    validateLocalId(id)
    try {
      const raw = await fs.readFile(path.join(this._dir(id), 'meta.json'), 'utf8')
      const meta = JSON.parse(raw)
      if (!meta || meta.id !== id || meta.version !== 1) fail('LOCAL_SNAPSHOT_INVALID', '本机快照元数据无效')
      return meta
    } catch (error) {
      if (error?.code === 'ENOENT') return null
      throw error
    }
  }

  async getManifest({ id, keys, vaultId }) {
    validateLocalId(id)
    const meta = await this.getMeta(id)
    if (!meta) fail('LOCAL_SNAPSHOT_MISSING', '本机快照不存在')
    const bytes = await fs.readFile(path.join(this._dir(id), 'manifest'))
    const manifest = decryptManifest(keys, vaultId, id, bytes)
    validateManifestShape(manifest)
    return manifest
  }

  async getChunkRecord(id, chunkId) {
    validateLocalId(id)
    if (typeof chunkId !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(chunkId)) {
      fail('LOCAL_SNAPSHOT_INVALID', '块 ID 格式无效')
    }
    try {
      return await fs.readFile(path.join(this._dir(id), 'chunks', chunkId))
    } catch (error) {
      if (error?.code === 'ENOENT') return null
      throw error
    }
  }

  async listSnapshots() {
    let entries
    try { entries = await fs.readdir(this.root, { withFileTypes: true }) } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw error
    }
    const list = []
    for (const dirent of entries) {
      if (!dirent.isDirectory() || dirent.name.startsWith('.tmp-')) continue
      const meta = await this.getMeta(dirent.name).catch(() => null)
      if (meta) list.push(meta)
    }
    return list.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
  }

  async deleteSnapshot(id) {
    validateLocalId(id)
    await fs.rm(this._dir(id), { recursive: true, force: true })
  }

  async exists(id) {
    validateLocalId(id)
    return pathExists(this._dir(id))
  }

  async cleanupTemporary() {
    let entries
    try { entries = await fs.readdir(this.root, { withFileTypes: true }) } catch { return 0 }
    let removed = 0
    for (const dirent of entries) {
      if (dirent.isDirectory() && dirent.name.startsWith('.tmp-')) {
        await fs.rm(path.join(this.root, dirent.name), { recursive: true, force: true })
        removed++
      }
    }
    return removed
  }
}
