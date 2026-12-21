import { promises as fs } from 'node:fs'
import path from 'node:path'
import { SyncError, fail } from './errors.mjs'
import {
  applyStagedTree, assertManifestCompatible, collectReusableChunks, stageRestore,
} from './restore.mjs'
import { createPortableManifest } from './scope.mjs'
import { pathExists } from './util.mjs'

function isWithinOrEqual(child, parent) {
  const c = comparablePath(child)
  const p = comparablePath(parent)
  return c === p || c.startsWith(p + path.sep)
}

function comparablePath(value) {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * Full restore with pre-restore local safety backup:
 *  - compatibility is checked before creating the safety backup;
 *  - current local data provides reusable plaintext chunks;
 *  - target is staged completely before apply; apply is journaled and rollback-capable;
 *  - cloud restore promotes the safety backup to the single visible local backup;
 *  - local-backup restore keeps the source backup visible and removes the temporary safety backup.
 */
export async function performRestore({
  targetDshHome, targetRoots, keys, vaultId, manifest, sourceKind, sourceId = null,
  localStore, visibleLocalBackupId = null, getChunkRecord,
  workDir, journalPath = null, rollbackDir = null,
  sourceLabel = 'phone_upload', onProgress = () => {},
}) {
  if (!['cloud', 'local'].includes(sourceKind)) fail('INVALID_RESTORE_SOURCE', '恢复来源无效')
  if (!localStore) fail('LOCAL_STORE_REQUIRED', '恢复前必须有本机备份存储')
  if (sourceKind === 'local' && !sourceId) fail('INVALID_RESTORE_SOURCE', '恢复本机备份需要来源 ID')
  if (typeof getChunkRecord !== 'function') fail('INVALID_RESTORE_SOURCE', '缺少块来源')
  if (isWithinOrEqual(localStore.root, targetDshHome)) {
    fail('LOCAL_STORE_INSIDE_TARGET', '本机备份目录不能放在酒馆数据目录内')
  }
  assertManifestCompatible(manifest)
  // No-op when the phone already holds exactly this content: skip the safety
  // backup and file rewrite, and let the UI report "无需恢复".
  const current = await createPortableManifest({
    dshHome: targetDshHome, sourceRoots: targetRoots, keys, vaultId,
    snapshotId: manifest.snapshotId, source: 'phone_upload',
  })
  if (current.manifest.contentDigest === manifest.contentDigest) {
    return {
      status: 'identical',
      sourceKind,
      sourceId,
      visibleLocalBackupId: visibleLocalBackupId || null,
      changed: false,
      reusedChunks: 0,
      summary: manifest.summary,
      contentDigest: manifest.contentDigest,
      sourceLabel,
    }
  }
  const workAbs = path.resolve(workDir)
  if (isWithinOrEqual(workAbs, targetDshHome)) fail('WORKDIR_INSIDE_TARGET', '恢复工作目录不能放在酒馆数据根内')
  if (await pathExists(workAbs)) {
    const existing = await fs.readdir(workAbs)
    if (existing.length > 0) fail('WORKDIR_NOT_EMPTY', '恢复工作目录不是空的')
  }
  await fs.mkdir(workAbs, { recursive: true, mode: 0o700 })

  let safety = null
  let applied = false
  try {
    onProgress({ phase: 'local-backup', done: 0, total: 1 })
    safety = await localStore.createSnapshot({
      dshHome: targetDshHome, sourceRoots: targetRoots, keys, vaultId,
      source: 'local_backup', onProgress,
    })
    onProgress({ phase: 'local-backup', done: 1, total: 1 })
    const needed = new Set((manifest.entries || [])
      .filter(entry => entry.type === 'file')
      .flatMap(entry => entry.chunkIds))
    onProgress({ phase: 'staging', done: 0, total: needed.size, bytes: 0 })
    const reuseDir = path.join(workAbs, 'reuse')
    const reuse = await collectReusableChunks({
      dshHome: targetDshHome, roots: targetRoots, keys, neededIds: needed, reuseDir,
    })
    const stagingDir = path.join(workAbs, 'staging')
    await stageRestore({
      manifest, targetRoots, targetDshHome, stagingDir, keys, vaultId,
      getChunkRecord, reuseDir, onProgress,
    })
    onProgress({ phase: 'apply', done: 0, total: 1 })
    await applyStagedTree({
      targetDshHome, stagingDir,
      journalPath: journalPath ? path.resolve(journalPath) : path.join(workAbs, 'journal.json'),
      rollbackDir: rollbackDir ? path.resolve(rollbackDir) : path.join(workAbs, 'rollback'),
      jobId: safety.meta.id,
    })
    applied = true
    onProgress({ phase: 'apply', done: 1, total: 1 })
    const warnings = []
    let visible = null
    if (sourceKind === 'cloud') {
      visible = safety.meta.id
      if (visibleLocalBackupId && visibleLocalBackupId !== safety.meta.id) {
        await localStore.deleteSnapshot(visibleLocalBackupId).catch(error => warnings.push(`清理旧本机备份失败：${error?.message || error}`))
      }
    } else {
      visible = sourceId
      await localStore.deleteSnapshot(safety.meta.id).catch(error => warnings.push(`清理临时安全备份失败：${error?.message || error}`))
    }
    await fs.rm(workAbs, { recursive: true, force: true }).catch(error => warnings.push(`清理工作目录失败：${error?.message || error}`))
    return {
      status: 'restored',
      sourceKind,
      sourceId: sourceKind === 'cloud' ? sourceId : sourceId,
      visibleLocalBackupId: visible,
      safetyLocalBackupId: sourceKind === 'cloud' ? safety.meta.id : null,
      reusedChunks: reuse.count,
      summary: manifest.summary,
      warnings,
      sourceLabel,
    }
  } catch (error) {
    const unrecoverable = error instanceof SyncError && error.code === 'APPLY_AND_RECOVERY_FAILED'
    if (!applied) {
      if (safety && !unrecoverable) {
        await localStore.deleteSnapshot(safety.meta.id).catch(() => {})
      }
      if (!unrecoverable) await fs.rm(workAbs, { recursive: true, force: true }).catch(() => {})
    }
    throw error
  }
}
