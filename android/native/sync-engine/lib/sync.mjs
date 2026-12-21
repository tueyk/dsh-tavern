import crypto from 'node:crypto'
import {
  MAX_SNAPSHOTS, SNAPSHOT_FORMAT_VERSION,
} from './constants.mjs'
import { ApiClient } from './api-client.mjs'
import { deriveSubkeys, encryptChunk, chunkIdFor, encryptManifest, decryptManifest } from './crypto.mjs'
import { SyncError, fail } from './errors.mjs'
import { createPortableManifest } from './scope.mjs'
import { validateManifestShape } from './manifest.mjs'

const MANIFEST_LIST_CONCURRENCY = 4

export function keysForVault(record, vaultKey) {
  return deriveSubkeys(record, vaultKey)
}

/**
 * Fetch and decrypt cloud snapshot manifests. Unsupported newer/older manifest versions are
 * returned with `unsupported` instead of failing the entire list.
 */
export async function listCloudSnapshots({ api, vaultRecord, vaultKey, keys }) {
  const subkeys = keys || keysForVault(vaultRecord, vaultKey)
  const meta = await api.getMeta()
  const metas = await api.listSnapshots()
  const snapshots = new Array(metas.length)
  let nextIndex = 0
  async function loadOne() {
    while (nextIndex < metas.length) {
      const index = nextIndex++
      const snapshotMeta = metas[index]
      const bytes = await api.getSnapshotManifest(snapshotMeta.id)
      let manifest
      try {
        manifest = decryptManifest(subkeys, vaultRecord.vaultId, snapshotMeta.id, bytes)
        validateManifestShape(manifest)
      } catch (error) {
        if (error instanceof SyncError && [
          'MANIFEST_UNSUPPORTED_VERSION', 'MANIFEST_FORMAT_INVALID',
        ].includes(error.code)) {
          snapshots[index] = { meta: snapshotMeta, unsupported: true, error }
          continue
        }
        throw error
      }
      snapshots[index] = {
        meta: snapshotMeta,
        manifest,
        summary: manifest.summary,
        contentDigest: manifest.contentDigest,
      }
    }
  }
  const workers = Math.min(MANIFEST_LIST_CONCURRENCY, metas.length)
  await Promise.all(Array.from({ length: workers }, () => loadOne()))
  return { meta, snapshots }
}

export function warningsForUpload({ manifest, baselineSummary, missingDshHome }) {
  const warnings = []
  const summary = manifest.summary
  const reasons = []
  if (missingDshHome) reasons.push('找不到酒馆数据目录')
  if (summary.files === 0) reasons.push('没有可同步的文件')
  if (summary.bytes === 0) reasons.push('同步数据为 0 字节')
  if (reasons.length > 0) {
    warnings.push({
      kind: 'empty', title: '数据为空', reasons,
      message: '当前没有可备份的酒馆数据。仍要上传吗？',
      current: summary,
    })
  }
  if (baselineSummary) {
    const shrinkReasons = []
    for (const field of ['chats', 'cards', 'worldbooks']) {
      if (Number(baselineSummary[field]) > 0 && Number(summary[field]) === 0) {
        shrinkReasons.push(`${field} 从 ${baselineSummary[field]} 变为 0`)
      }
    }
    if (Number(baselineSummary.files) > 0 && Number(summary.files) < Number(baselineSummary.files) / 2) {
      shrinkReasons.push(`文件数从 ${baselineSummary.files} 变为 ${summary.files}`)
    }
    if (Number(baselineSummary.bytes) > 0 && Number(summary.bytes) < Number(baselineSummary.bytes) / 2) {
      shrinkReasons.push(`总字节从 ${baselineSummary.bytes} 变为 ${summary.bytes}`)
    }
    if (shrinkReasons.length > 0) {
      warnings.push({
        kind: 'shrink', title: '数据明显变少',
        reasons: shrinkReasons,
      message: '当前要上传的数据比上次少了很多。仍要上传吗？',
        current: summary, baseline: baselineSummary,
      })
    }
  }
  return warnings
}

/**
 * Upload a new encrypted snapshot. Prompts (empty/shrink/eviction) are returned through `confirm`;
 * no chunk/manifest is uploaded until every prompt is accepted. The caller must provide a
 * confirm callback when prompts exist; otherwise the operation fails with CONFIRM_REQUIRED.
 */
export async function uploadSnapshot({
  api, vaultRecord, vaultKey, keys, dshHome, sourceRoots, snapshotId = crypto.randomUUID(),
  source = 'phone_upload', producer = {}, compat = {}, baseline = null, confirm = null,
  onProgress = () => {}, createdAtClient,
}) {
  const subkeys = keys || keysForVault(vaultRecord, vaultKey)
  const vaultId = vaultRecord.vaultId
  onProgress({ phase: 'scan', done: 0, total: 1 })
  const scan = await createPortableManifest({
    dshHome, sourceRoots, keys: subkeys, vaultId, snapshotId, source,
    producer, compat, createdAtClient,
  })
  onProgress({ phase: 'scan', done: 1, total: 1 })

  const cloud = await listCloudSnapshots({ api, vaultRecord, keys: subkeys })
  const maxSnapshots = Number(cloud.meta.maxSnapshots) || MAX_SNAPSHOTS
  const matched = cloud.snapshots.find(item => !item.unsupported && item.contentDigest === scan.manifest.contentDigest)
  if (matched) {
    return {
      status: 'identical', snapshotId: matched.meta.id, matched: matched.meta,
      manifest: scan.manifest, diagnostics: scan.diagnostics, snapshots: cloud.snapshots,
    }
  }

  let baselineSummary = baseline?.summary
  if (!baselineSummary && baseline?.snapshotId) {
    const base = cloud.snapshots.find(item => item.meta.id === baseline.snapshotId)
    if (base && !base.unsupported) baselineSummary = base.summary
  }
  const warnings = warningsForUpload({
    manifest: scan.manifest, baselineSummary, missingDshHome: scan.diagnostics.missingDshHome,
  })

  const prompts = []
  if (warnings.length > 0) prompts.push({ kind: 'warnings', warnings })
  let oldest = null
  if (cloud.snapshots.length >= maxSnapshots) {
    oldest = cloud.snapshots[0]
    prompts.push({
      kind: 'evict',
      message: `云端已有 ${maxSnapshots} 份存档，上传后会删除最旧的一份。继续上传吗？`,
      oldest: oldest.meta, maxSnapshots,
    })
  }
  if (prompts.length > 0) {
    if (typeof confirm !== 'function') {
      fail('CONFIRM_REQUIRED', '需要用户确认后才能上传', { prompts })
    }
    for (const prompt of prompts) {
      const accepted = await confirm(prompt)
      if (!accepted) {
        return {
          status: 'cancelled', manifest: scan.manifest, diagnostics: scan.diagnostics,
          reason: prompt.kind, snapshots: cloud.snapshots,
        }
      }
    }
  }

  const allChunkIds = [...new Set(scan.manifest.entries
    .filter(entry => entry.type === 'file')
    .flatMap(entry => entry.chunkIds))]
  const present = new Set(await api.presentChunks(allChunkIds))
  const initiallyMissing = allChunkIds.filter(id => !present.has(id))
  let uploadedChunks = 0
  let uploadedBytes = 0
  onProgress({ phase: 'upload', done: 0, total: initiallyMissing.length })

  for (const entry of scan.manifest.entries) {
    if (entry.type !== 'file') continue
    if (entry.chunkIds.every(id => present.has(id))) continue
    const adapter = scan.fileAdapters.get(entry.path)
    if (!adapter) fail('SNAPSHOT_CHANGED', `上传时找不到文件适配器：${entry.path}`)
    let index = 0
    for await (const chunk of adapter()) {
      const id = chunkIdFor(subkeys, chunk)
      if (entry.chunkIds[index] !== id) {
        fail('SNAPSHOT_CHANGED', `扫描后文件发生变化，请重新上传：${entry.path}`)
      }
      index++
      if (present.has(id)) continue
      const encrypted = encryptChunk(subkeys, vaultId, chunk)
      if (encrypted.id !== id) fail('INTERNAL_CHUNK_ID', '块 ID 不一致')
      await api.putChunk(id, encrypted.record)
      present.add(id)
      uploadedChunks++
      uploadedBytes += encrypted.record.length
      onProgress({
        phase: 'upload', done: uploadedChunks, total: initiallyMissing.length, uploadedBytes,
      })
    }
    if (index !== entry.chunkIds.length) {
      fail('SNAPSHOT_CHANGED', `扫描后文件发生变化，请重新上传：${entry.path}`)
    }
  }

  for (const id of allChunkIds) {
    if (!present.has(id)) fail('UPLOAD_INCOMPLETE', `仍有未上传的块：${id}`)
  }
  onProgress({ phase: 'manifest', done: 0, total: 1 })
  const encryptedManifest = encryptManifest(subkeys, vaultId, snapshotId, scan.manifest)
  await api.putManifest(encryptedManifest.sha256, encryptedManifest.bytes)
  onProgress({ phase: 'manifest', done: 1, total: 1 })
  const commit = await api.commitSnapshot({
    id: snapshotId,
    manifestSha256: encryptedManifest.sha256,
    chunkIds: allChunkIds,
    ...(oldest ? { expectedEvict: oldest.meta.id } : {}),
  })
  return {
    status: 'uploaded', snapshot: commit.snapshot, evicted: commit.evicted || [],
    manifest: scan.manifest, summary: scan.manifest.summary, contentDigest: scan.manifest.contentDigest,
    diagnostics: scan.diagnostics, uploadedChunks, uploadedBytes, snapshots: cloud.snapshots,
  }
}

export function createClient({ baseUrl, token, timeoutMs }) {
  return new ApiClient({ baseUrl, token, timeoutMs })
}

export { decryptManifest, encryptManifest, SNAPSHOT_FORMAT_VERSION }
