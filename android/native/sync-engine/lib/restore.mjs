import crypto from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  ENGINE_VERSION, PATH_BINDING_VERSION, SNAPSHOT_FORMAT_VERSION, CHUNKER_VERSION,
} from './constants.mjs'
import { SyncError, fail } from './errors.mjs'
import { chunkIdFor, decryptChunk } from './crypto.mjs'
import { validateManifestShape } from './manifest.mjs'
import {
  assertSafeRelPath, atomicWriteFile, pathExists, resolveUnder,
} from './util.mjs'
import {
  SCOPE_ROOT_DIRS, SCOPE_ROOT_FILES, scanPortableTree,
  materializeWorkspaceForWrite, materializeCordisForWrite, materializeGeneratedForWrite,
} from './scope.mjs'
import {
  encodeDshSegment, sessionProjectDirName, projectKey,
} from './bindings.mjs'
import {
  isSessionLogName, isZstdName, readSessionLogHeader, rewriteSessionLog,
} from './sessions.mjs'

export const MANAGED_ROOTS = Object.freeze([...new Set([...SCOPE_ROOT_FILES, ...SCOPE_ROOT_DIRS])])
const SESSION_PREFIX = 'profile-data/tavern/sessions/@session/'
const JOURNAL_VERSION = 1
const SUPPORTED_DATA_SCHEMAS = new Set([1])
const SUPPORTED_SESSION_FORMATS = new Set([4])

function compareSemver(a, b) {
  const parse = value => {
    if (typeof value !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(value)) return null
    return value.split(/[-+]/)[0].split('.').map(Number)
  }
  const pa = parse(a)
  const pb = parse(b)
  if (!pa || !pb) throw new SyncError('INCOMPATIBLE_ARCHIVE', '存档的引擎版本号无效')
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1
  }
  return 0
}

/**
 * Validate format/binding/schema compatibility. Throws INCOMPATIBLE_ARCHIVE before any target
 * file is touched. Compatibility policy is intentionally conservative for v1.
 */
export function assertManifestCompatible(manifest) {
  if (!manifest || typeof manifest !== 'object') {
    fail('INCOMPATIBLE_ARCHIVE', '存档格式无效')
  }
  if (manifest.formatVersion !== SNAPSHOT_FORMAT_VERSION ||
      manifest.pathBindingVersion !== PATH_BINDING_VERSION ||
      manifest.chunkerVersion !== CHUNKER_VERSION) {
    fail('INCOMPATIBLE_ARCHIVE', '存档格式版本与当前客户端不兼容', {
      required: {
        formatVersion: manifest.formatVersion,
        pathBindingVersion: manifest.pathBindingVersion,
        chunkerVersion: manifest.chunkerVersion,
      },
      supported: {
        formatVersion: SNAPSHOT_FORMAT_VERSION,
        pathBindingVersion: PATH_BINDING_VERSION,
        chunkerVersion: CHUNKER_VERSION,
      },
    })
  }
  validateManifestShape(manifest)
  const compat = manifest.compat
  if (!SUPPORTED_DATA_SCHEMAS.has(compat.dataSchemaVersion)) {
    fail('INCOMPATIBLE_ARCHIVE', '存档的酒馆数据版本与当前客户端不兼容', {
      dataSchemaVersion: compat.dataSchemaVersion,
      supported: [...SUPPORTED_DATA_SCHEMAS],
    })
  }
  if (compat.sessionFormatVersion !== undefined && !SUPPORTED_SESSION_FORMATS.has(compat.sessionFormatVersion)) {
    fail('INCOMPATIBLE_ARCHIVE', '存档的 DSH 会话格式与当前客户端不兼容', {
      sessionFormatVersion: compat.sessionFormatVersion,
      supported: [...SUPPORTED_SESSION_FORMATS],
    })
  }
  if (compat.minEngineVersion !== undefined &&
      compareSemver(compat.minEngineVersion, ENGINE_VERSION) > 0) {
    fail('INCOMPATIBLE_ARCHIVE', '存档需要更新版本的同步引擎', {
      minEngineVersion: compat.minEngineVersion, engineVersion: ENGINE_VERSION,
    })
  }
  return true
}

function classifyRestorePath(rel) {
  if (rel.startsWith(SESSION_PREFIX)) {
    const rest = rel.slice(SESSION_PREFIX.length)
    const slash = rest.indexOf('/')
    if (slash <= 0 || slash === rest.length - 1) fail('MANIFEST_INVALID', '会话逻辑路径无效')
    const encSid = rest.slice(0, slash)
    const sub = rest.slice(slash + 1)
    assertSafeRelPath(`${encSid}/${sub}`)
    return { kind: 'session', encSid, sub }
  }
  return { kind: 'ordinary' }
}

function transformKindFor(rel) {
  if (rel === 'profiles/tavern/cordis.patch.yml') return 'cordis'
  if (rel === 'profile-data/tavern/storages/workspace.json') return 'workspace'
  if (/^profile-data\/tavern\/data\/plugins\/[^/]+\/\.tavern-entry\.mjs$/.test(rel)) return 'plugin-entry'
  return 'raw'
}

function stagePath(stagingDir, rel) {
  return resolveUnder(stagingDir, rel)
}

function makeChunkReader({ keys, vaultId, getChunkRecord, reuseDir }) {
  const seen = new Map()
  return async function readChunk(chunkId) {
    if (seen.has(chunkId)) return seen.get(chunkId)
    let plain
    if (reuseDir) {
      try {
        plain = await fs.readFile(path.join(reuseDir, chunkId))
        if (chunkIdFor(keys, plain) !== chunkId) fail('CHUNK_ID_MISMATCH', '复用块内容与块 ID 不一致')
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
        plain = null
      }
    }
    if (!plain) {
      if (typeof getChunkRecord !== 'function') fail('CHUNK_MISSING', '没有可用的块来源')
      const record = await getChunkRecord(chunkId)
      if (record === null || record === undefined) {
        fail('CHUNK_DOWNLOAD_MISSING', `云端/本地来源缺少块：${chunkId}`)
      }
      plain = decryptChunk(keys, vaultId, chunkId, record)
    }
    return plain
  }
}

async function assembleBuffer(entry, readChunk) {
  const parts = []
  let size = 0
  for (const id of entry.chunkIds) {
    const chunk = await readChunk(id)
    size += chunk.length
    parts.push(chunk)
  }
  if (size !== entry.size) {
    fail('STAGED_FILE_SIZE_MISMATCH', `文件大小校验失败：${entry.path}`)
  }
  return Buffer.concat(parts)
}

async function writeRawFile(entry, destination, readChunk) {
  await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 })
  if (entry.chunkIds.length === 0) {
    if (entry.size !== 0) fail('STAGED_FILE_SIZE_MISMATCH', `文件大小校验失败：${entry.path}`)
    await fs.writeFile(destination, Buffer.alloc(0), { mode: 0o600 })
    return
  }
  let total = 0
  const handle = await fs.open(destination, 'w', 0o600)
  try {
    for (const id of entry.chunkIds) {
      const chunk = await readChunk(id)
      total += chunk.length
      await handle.write(chunk)
    }
  } finally {
    await handle.close()
  }
  if (total !== entry.size) {
    await fs.unlink(destination).catch(() => {})
    fail('STAGED_FILE_SIZE_MISMATCH', `文件大小校验失败：${entry.path}`)
  }
}

async function writeBufferFile(destination, buffer) {
  await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 })
  await fs.writeFile(destination, buffer, { mode: 0o600 })
}

/**
 * Collect plaintext chunks that already exist in the current local tree. They are written under
 * reuseDir (outside the DSH root) so stageRestore can avoid downloading unchanged chunks.
 */
export async function collectReusableChunks({
  dshHome, roots, keys, neededIds, reuseDir,
}) {
  const needed = neededIds instanceof Set ? neededIds : new Set(neededIds)
  if (needed.size === 0) return { count: 0, scannedFiles: 0 }
  await fs.mkdir(reuseDir, { recursive: true, mode: 0o700 })
  const scan = await scanPortableTree({ dshHome, sourceRoots: roots, keys })
  let count = 0
  let scannedFiles = 0
  for (const entry of scan.entries) {
    if (entry.type !== 'file') continue
    if (!entry.chunkIds.some(id => needed.has(id))) continue
    scannedFiles++
    const adapter = scan.fileAdapters.get(entry.path)
    if (!adapter) continue
    for await (const chunk of adapter()) {
      const id = chunkIdFor(keys, chunk)
      if (!needed.has(id)) continue
      const target = path.join(reuseDir, id)
      if (await pathExists(target)) continue
      await fs.writeFile(target, chunk, { mode: 0o600 })
      count++
    }
  }
  return { count, scannedFiles }
}

/**
 * Reconstruct and verify a manifest into a staging mirror of DSH_HOME. The staging directory
 * must be empty; the caller must keep it outside DSH_HOME and clean it after apply/failure.
 * Content is materialized with targetRoots. No target file is touched.
 */
export async function stageRestore({
  manifest, targetRoots, stagingDir, keys, vaultId, getChunkRecord, reuseDir = null,
  targetDshHome = null, onProgress = () => {},
}) {
  assertManifestCompatible(manifest)
  const stagingAbs = path.resolve(stagingDir)
  const targetAbs = targetDshHome ? path.resolve(targetDshHome) : null
  if (targetAbs && isWithinOrEqual(stagingAbs, targetAbs)) {
    fail('STAGING_INSIDE_TARGET', 'staging 目录不能在酒馆数据根内')
  }
  await fs.mkdir(stagingAbs, { recursive: true, mode: 0o700 })
  const existing = await fs.readdir(stagingAbs)
  if (existing.length > 0) fail('STAGING_NOT_EMPTY', 'staging 目录不是空的')
  if (reuseDir) await fs.mkdir(reuseDir, { recursive: true, mode: 0o700 })

  const readChunk = makeChunkReader({ keys, vaultId, getChunkRecord, reuseDir })
  const entries = validateManifestShape(manifest)
  const neededChunks = new Set()
  for (const entry of entries) {
    if (entry.type === 'file') for (const id of entry.chunkIds) neededChunks.add(id)
  }
  const totalChunks = neededChunks.size
  const countedChunks = new Set()
  let doneChunks = 0
  let doneBytes = 0
  const countedReadChunk = async function (chunkId) {
    const data = await readChunk(chunkId)
    if (!countedChunks.has(chunkId)) {
      countedChunks.add(chunkId)
      doneChunks += 1
      doneBytes += data.length
      if (totalChunks > 0) {
        onProgress({ phase: 'staging', done: doneChunks, total: totalChunks, bytes: doneBytes })
      }
    }
    return data
  }
  if (totalChunks > 0) onProgress({ phase: 'staging', done: 0, total: totalChunks, bytes: 0 })
  const ordinaryFiles = []
  const sessionGroups = new Map()
  for (const entry of entries) {
    if (entry.type === 'dir') {
      if (entry.path.startsWith(SESSION_PREFIX)) fail('MANIFEST_INVALID', '会话逻辑目录不能作为目录条目')
      await fs.mkdir(stagePath(stagingAbs, entry.path), { recursive: true, mode: 0o700 })
      continue
    }
    const kind = classifyRestorePath(entry.path)
    if (kind.kind === 'session') {
      if (!sessionGroups.has(kind.encSid)) sessionGroups.set(kind.encSid, [])
      sessionGroups.get(kind.encSid).push({ entry, sub: kind.sub })
    } else {
      ordinaryFiles.push(entry)
    }
  }

  let stagedFiles = 0
  for (const entry of ordinaryFiles) {
    const kind = transformKindFor(entry.path)
    const destination = stagePath(stagingAbs, entry.path)
    if (kind === 'raw') {
      await writeRawFile(entry, destination, countedReadChunk)
    } else {
      await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 })
      const raw = await assembleBuffer(entry, countedReadChunk)
      let decoded
      if (kind === 'workspace') {
        let parsed
        try { parsed = JSON.parse(raw.toString('utf8')) } catch { fail('STAGED_CONFIG_INVALID', 'workspace.json 不是有效 JSON') }
        decoded = Buffer.from(JSON.stringify(materializeWorkspaceForWrite(parsed, targetRoots), null, 2) + '\n', 'utf8')
      } else if (kind === 'cordis') {
        decoded = Buffer.from(materializeCordisForWrite(raw.toString('utf8'), targetRoots), 'utf8')
      } else {
        decoded = Buffer.from(materializeGeneratedForWrite(raw.toString('utf8'), targetRoots), 'utf8')
      }
      await writeBufferFile(destination, decoded)
    }
    stagedFiles++
  }

  for (const [encSid, group] of sessionGroups) {
    const logs = group.filter(item => isSessionLogName(path.posix.basename(item.sub)))
    if (logs.length === 0) {
      fail('SESSION_LOG_MISSING', `会话组缺少会话日志：${encSid}`)
    }
    const processedLogs = []
    let placement = null
    for (const item of logs) {
      const zstd = isZstdName(path.posix.basename(item.sub))
      const raw = await assembleBuffer(item.entry, countedReadChunk)
      let decoded
      try {
        decoded = rewriteSessionLog(raw, { zstd, mode: 'decode', rootSet: targetRoots })
      } catch (error) {
        if (error instanceof SyncError) throw error
        fail('SESSION_LOG_INVALID', `会话日志无法解码：${item.entry.path}`)
      }
      const header = readSessionLogHeader(decoded, zstd)
      if (encodeDshSegment(header.id) !== encSid) {
        fail('SESSION_GROUP_INVALID', '会话日志 ID 与逻辑路径不一致')
      }
      const projectDir = header.cwd === undefined ? '_no-cwd' : projectKey(header.cwd)
      const sidSeg = encodeDshSegment(header.id)
      const nextPlacement = { projectDir, sidSeg, id: header.id, cwd: header.cwd }
      if (!placement) placement = nextPlacement
      else if (placement.projectDir !== nextPlacement.projectDir || placement.sidSeg !== nextPlacement.sidSeg) {
        fail('SESSION_GROUP_INCONSISTENT', '同一会话组的日志指向不同目录')
      }
      processedLogs.push({ item, decoded })
    }
    const baseRel = `profile-data/tavern/sessions/${placement.projectDir}/${placement.sidSeg}`
    const destinationBase = resolveUnder(stagingAbs, baseRel)
    await fs.mkdir(destinationBase, { recursive: true, mode: 0o700 })
    for (const { item, decoded } of processedLogs) {
      const destination = resolveUnder(destinationBase, item.sub)
      await writeBufferFile(destination, decoded)
      stagedFiles++
    }
    for (const item of group) {
      if (logs.includes(item)) continue
      const destination = resolveUnder(destinationBase, item.sub)
      await writeRawFile(item.entry, destination, countedReadChunk)
      stagedFiles++
    }
  }
  onProgress({ phase: 'staged', files: stagedFiles })
  return { stagingDir: stagingAbs, files: stagedFiles }
}

function rollbackName(index) {
  return String(index).padStart(2, '0')
}

function isWithinOrEqual(child, parent) {
  const c = comparablePath(child)
  const p = comparablePath(parent)
  return c === p || c.startsWith(p + path.sep)
}

function comparablePath(value) {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

async function lstatOrNull(target) {
  try { return await fs.lstat(target) } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

async function readJournal(journalPath) {
  try {
    return JSON.parse(await fs.readFile(journalPath, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    if (error instanceof SyntaxError) fail('JOURNAL_INVALID', '恢复日志损坏')
    throw error
  }
}

function validateJournal(journal) {
  if (!journal || journal.version !== JOURNAL_VERSION || !['applying', 'committed'].includes(journal.state) ||
      !Array.isArray(journal.roots) || journal.roots.join('\u0000') !== MANAGED_ROOTS.join('\u0000') ||
      typeof journal.targetRoot !== 'string' || typeof journal.rollbackDir !== 'string' ||
      !journal.existed || typeof journal.existed !== 'object') {
    fail('JOURNAL_INVALID', '恢复日志格式无效')
  }
  for (const root of MANAGED_ROOTS) {
    if (typeof journal.existed[root] !== 'boolean') fail('JOURNAL_INVALID', '恢复日志缺少原始状态')
  }
}

/**
 * Roll back a crashed, uncommitted apply or finish cleanup for a committed apply.
 * Idempotent. Must be called before Tavern may start or before another apply.
 */
export async function recoverInterruptedApply({ journalPath }) {
  const journal = await readJournal(journalPath)
  if (!journal) return { recovered: false, state: null }
  validateJournal(journal)
  if (journal.state === 'committed') {
    await fs.rm(journal.rollbackDir, { recursive: true, force: true })
    await fs.rm(journalPath, { force: true })
    return { recovered: true, state: 'committed', action: 'cleanup' }
  }
  for (let index = 0; index < journal.roots.length; index++) {
    const root = journal.roots[index]
    const target = path.join(journal.targetRoot, ...root.split('/'))
    const rollback = path.join(journal.rollbackDir, rollbackName(index))
    const backup = await lstatOrNull(rollback)
    if (backup) {
      if (await lstatOrNull(target)) await fs.rm(target, { recursive: true, force: true })
      await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
      await fs.rename(rollback, target)
    } else if (journal.existed[root] === false) {
      if (await lstatOrNull(target)) await fs.rm(target, { recursive: true, force: true })
    }
  }
  await fs.rm(journal.rollbackDir, { recursive: true, force: true })
  await fs.rm(journalPath, { force: true })
  return { recovered: true, state: 'applying', action: 'rollback' }
}

function assertSafeAuxPath(label, value, targetRoot) {
  const abs = path.resolve(value)
  if (isWithinOrEqual(abs, targetRoot)) {
    fail('AUX_INSIDE_TARGET', `${label} 不能位于酒馆数据根内`)
  }
  return abs
}

/**
 * Atomically-ish replace managed roots under targetDshHome with staged roots. Old roots are
 * moved to rollbackDir first; a journal written before any move lets a crash be rolled back.
 */
export async function applyStagedTree({
  targetDshHome, stagingDir, journalPath, rollbackDir, jobId = crypto.randomUUID(),
}) {
  const targetRoot = path.resolve(targetDshHome)
  const stagingRoot = path.resolve(stagingDir)
  const journalAbs = assertSafeAuxPath('恢复日志', journalPath, targetRoot)
  const rollbackAbs = assertSafeAuxPath('回滚目录', rollbackDir, targetRoot)
  if (await lstatOrNull(journalAbs)) fail('RECOVERY_REQUIRED', '存在未完成的恢复日志，先执行恢复处理')
  if (await lstatOrNull(rollbackAbs)) {
    const leftovers = await fs.readdir(rollbackAbs)
    if (leftovers.length > 0) fail('ROLLBACK_NOT_EMPTY', '回滚目录不是空的')
  }
  await fs.mkdir(path.dirname(journalAbs), { recursive: true, mode: 0o700 })
  await fs.mkdir(rollbackAbs, { recursive: true, mode: 0o700 })
  const existed = {}
  for (const root of MANAGED_ROOTS) {
    existed[root] = Boolean(await lstatOrNull(path.join(targetRoot, ...root.split('/'))))
  }
  const journal = {
    version: JOURNAL_VERSION, jobId, state: 'applying', targetRoot,
    stagingRoot, rollbackDir: rollbackAbs, roots: [...MANAGED_ROOTS], existed,
    startedAt: new Date().toISOString(),
  }
  await atomicWriteFile(journalAbs, JSON.stringify(journal, null, 2) + '\n')
  try {
    for (let index = 0; index < MANAGED_ROOTS.length; index++) {
      const root = MANAGED_ROOTS[index]
      if (!existed[root]) continue
      const target = path.join(targetRoot, ...root.split('/'))
      const rollback = path.join(rollbackAbs, rollbackName(index))
      await fs.rename(target, rollback)
    }
    for (const root of MANAGED_ROOTS) {
      const staged = path.join(stagingRoot, ...root.split('/'))
      if (!(await lstatOrNull(staged))) continue
      const target = path.join(targetRoot, ...root.split('/'))
      await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
      await fs.rename(staged, target)
    }
    journal.state = 'committed'
    await atomicWriteFile(journalAbs, JSON.stringify(journal, null, 2) + '\n')
    await fs.rm(rollbackAbs, { recursive: true, force: true }).catch(() => {})
    await fs.rm(journalAbs, { force: true }).catch(() => {})
    return { applied: true, jobId, roots: [...MANAGED_ROOTS] }
  } catch (error) {
    try { await recoverInterruptedApply({ journalPath: journalAbs }) } catch (recoveryError) {
      throw new SyncError('APPLY_AND_RECOVERY_FAILED', `替换失败且恢复未完成：${error?.message || error}；${recoveryError?.message || recoveryError}`)
    }
    throw error
  }
}

/** Build a chunk record getter backed by an ApiClient and an optional local encrypted chunk cache. */
export function createCloudChunkRecordGetter({ api, cacheDir = null }) {
  return async function getRecord(chunkId) {
    if (cacheDir) {
      try { return await fs.readFile(path.join(cacheDir, chunkId)) } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
    }
    const record = await api.getChunk(chunkId)
    if (!record) return null
    if (cacheDir) {
      await fs.mkdir(cacheDir, { recursive: true, mode: 0o700 })
      await fs.writeFile(path.join(cacheDir, chunkId), record, { mode: 0o600 })
    }
    return record
  }
}
