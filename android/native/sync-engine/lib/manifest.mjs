import {
  CHUNKER_VERSION, PATH_BINDING_VERSION, SNAPSHOT_FORMAT, SNAPSHOT_FORMAT_VERSION,
} from './constants.mjs'
import { SyncError } from './errors.mjs'
import { assertSafeRelPath, canonicalJson, isPlainObject, sha256Hex } from './util.mjs'

const FILE_PATH_PREFIX_CARDS = 'profile-data/tavern/data/resources/cards/'
const FILE_PATH_PREFIX_WORLDBOOKS = 'profile-data/tavern/data/resources/worldbooks/'
const FILE_PATH_PREFIX_PRESETS = 'profile-data/tavern/data/resources/presets/'
const FILE_PATH_PREFIX_CHATS = 'profile-data/tavern/data/chats/'
const FILE_PATH_PREFIX_PLUGINS = 'profile-data/tavern/data/plugins/'

export function contentDigestFor(entries) {
  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return sha256Hex(canonicalJson({
    formatVersion: SNAPSHOT_FORMAT_VERSION,
    pathBindingVersion: PATH_BINDING_VERSION,
    chunkerVersion: CHUNKER_VERSION,
    entries: sorted,
  }))
}

export function sortAndValidateEntries(entries) {
  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  for (let i = 0; i < sorted.length; i++) {
    const entry = sorted[i]
    if (!isPlainObject(entry) || (entry.type !== 'dir' && entry.type !== 'file')) {
      throw new SyncError('MANIFEST_INVALID', '清单条目类型无效')
    }
    assertSafeRelPath(entry.path)
    if (i > 0 && sorted[i - 1].path === entry.path) {
      throw new SyncError('MANIFEST_DUPLICATE_PATH', `清单路径重复：${entry.path}`)
    }
    if (entry.type === 'file') {
      if (!Number.isSafeInteger(entry.size) || entry.size < 0 || !Array.isArray(entry.chunkIds)) {
        throw new SyncError('MANIFEST_INVALID', '文件条目字段无效')
      }
      if (entry.chunkIds.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(id))) {
        throw new SyncError('MANIFEST_INVALID', '文件条目块 ID 无效')
      }
      if (entry.size === 0 && entry.chunkIds.length !== 0) {
        throw new SyncError('MANIFEST_INVALID', '空文件不能引用块')
      }
    } else if (Object.hasOwn(entry, 'size') || Object.hasOwn(entry, 'chunkIds')) {
      throw new SyncError('MANIFEST_INVALID', '目录条目不应带文件字段')
    }
  }
  return sorted
}

export function summarizeEntries(entries) {
  const files = entries.filter(entry => entry.type === 'file')
  const chats = new Set()
  const plugins = new Set()
  let bytes = 0
  let cards = 0
  let worldbooks = 0
  let presets = 0
  for (const entry of files) {
    bytes += entry.size
    if (entry.path.startsWith(FILE_PATH_PREFIX_CARDS)) cards++
    if (entry.path.startsWith(FILE_PATH_PREFIX_WORLDBOOKS)) worldbooks++
    if (entry.path.startsWith(FILE_PATH_PREFIX_PRESETS)) presets++
    if (entry.path.startsWith(FILE_PATH_PREFIX_CHATS)) {
      const rest = entry.path.slice(FILE_PATH_PREFIX_CHATS.length).split('/')[0]
      if (rest) chats.add(rest)
    }
    if (entry.path.startsWith(FILE_PATH_PREFIX_PLUGINS)) {
      const rest = entry.path.slice(FILE_PATH_PREFIX_PLUGINS.length).split('/')[0]
      if (rest) plugins.add(rest)
    }
  }
  return { bytes, files: files.length, chats: chats.size, cards, worldbooks, presets, plugins: plugins.size }
}

export function buildManifest({
  entries, source, origin, producer, compat, vaultId = '', snapshotId = '', createdAtClient,
}) {
  const sorted = sortAndValidateEntries(entries)
  const summary = summarizeEntries(sorted)
  const contentDigest = contentDigestFor(sorted)
  return {
    format: SNAPSHOT_FORMAT,
    formatVersion: SNAPSHOT_FORMAT_VERSION,
    vaultId,
    snapshotId,
    createdAtClient: createdAtClient || new Date().toISOString(),
    source,
    pathBindingVersion: PATH_BINDING_VERSION,
    chunkerVersion: CHUNKER_VERSION,
    origin: origin || null,
    producer: producer || {},
    compat: compat || {},
    entries: sorted,
    summary,
    contentDigest,
  }
}

export function validateManifestShape(manifest) {
  if (!isPlainObject(manifest) || manifest.format !== SNAPSHOT_FORMAT ||
      manifest.formatVersion !== SNAPSHOT_FORMAT_VERSION ||
      manifest.pathBindingVersion !== PATH_BINDING_VERSION ||
      manifest.chunkerVersion !== CHUNKER_VERSION) {
    throw new SyncError('MANIFEST_UNSUPPORTED_VERSION', '清单格式/版本不受支持')
  }
  if (!isPlainObject(manifest.compat)) throw new SyncError('MANIFEST_INVALID', '清单缺少兼容性信息')
  if (!Array.isArray(manifest.entries)) throw new SyncError('MANIFEST_INVALID', '清单条目缺失')
  const sorted = sortAndValidateEntries(manifest.entries)
  const digest = contentDigestFor(sorted)
  if (digest !== manifest.contentDigest) throw new SyncError('MANIFEST_DIGEST_MISMATCH', '清单内容摘要不匹配')
  return sorted
}
