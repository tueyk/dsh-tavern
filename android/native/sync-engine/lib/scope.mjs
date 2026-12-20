import { promises as fs } from 'node:fs'
import path from 'node:path'
import { Chunker } from './chunker.mjs'
import { chunkBuffer } from './chunker.mjs'
import { chunkIdFor } from './crypto.mjs'
import {
  decodeCordisPatch, decodeGeneratedText, decodeWorkspaceJson, encodeCordisPatch,
  encodeDshSegment, encodeGeneratedText, encodeWorkspaceJson, materializeTokens,
} from './bindings.mjs'
import { buildManifest, sortAndValidateEntries } from './manifest.mjs'
import { SyncError } from './errors.mjs'
import {
  isSessionLogName, isZstdName, rewriteSessionLog, readSessionLogHeader,
} from './sessions.mjs'
import { ENGINE_VERSION } from './constants.mjs'

export const SCOPE_ROOT_FILES = Object.freeze([
  '.credentials.yaml',
  '.openai-codex-auth.json',
  '.env',
  'settings.yaml',
  'profiles/tavern/cordis.patch.yml',
])

export const SCOPE_ROOT_DIRS = Object.freeze([
  '.agent-presets',
  'profile-data/tavern/data',
  'profile-data/tavern/storages',
  'profile-data/tavern/sessions',
  'attachments',
])

export const DATA_TOP_LEVEL_EXCLUDES = Object.freeze(new Set([
  '.conversation-locks',
  'diagnostics',
  'tmp-uploads',
  'update-diagnostics.jsonl',
  'cache',
]))

export const STORAGE_TOP_LEVEL_EXCLUDES = Object.freeze(new Set(['session_projcache']))

const MAX_TRANSFORMED_FILE = 64 * 1024 * 1024

function emptyDiagnostics() {
  return {
    missingDshHome: false,
    skippedSpecial: [],
    unparsedSessions: [],
    invalidConfig: [],
    nonPortablePaths: [],
  }
}

async function readdirSorted(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true })
  return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

function rawFileAdapter(absPath) {
  return async function* chunks() {
    const handle = await fs.open(absPath, 'r')
    const chunker = new Chunker()
    const buf = Buffer.allocUnsafe(1024 * 1024)
    try {
      while (true) {
        const { bytesRead } = await handle.read(buf, 0, buf.length, null)
        if (bytesRead === 0) break
        for (const chunk of chunker.push(buf.subarray(0, bytesRead))) yield chunk
      }
      for (const chunk of chunker.finish()) yield chunk
    } finally {
      await handle.close()
    }
  }
}

function bufferAdapter(readBuffer) {
  return async function* chunks() {
    const buf = Buffer.from(await readBuffer())
    yield* chunkBuffer(buf)
  }
}

function transformFileAdapter(absPath, transform, diagnostics) {
  return bufferAdapter(async () => {
    if (typeof transform !== 'function') throw new SyncError('INTERNAL', 'missing transform')
    const raw = await fs.readFile(absPath)
    if (raw.length > MAX_TRANSFORMED_FILE) {
      throw new SyncError('FILE_TOO_LARGE_FOR_TRANSFORM', `需要路径规范化的文件过大：${path.basename(absPath)}`)
    }
    return transform(raw)
  })
}

function workspaceAdapter(absPath, sourceRoots, diagnostics, relPath) {
  return bufferAdapter(async () => {
    const raw = await fs.readFile(absPath)
    if (raw.length > MAX_TRANSFORMED_FILE) failTooLarge(relPath)
    let parsed
    try {
      parsed = JSON.parse(raw.toString('utf8'))
    } catch {
      diagnostics.invalidConfig.push(relPath)
      return raw
    }
    const encoded = encodeWorkspaceJson(parsed, sourceRoots)
    return Buffer.from(JSON.stringify(encoded, null, 2) + '\n', 'utf8')
  })
}

function failTooLarge(relPath) {
  throw new SyncError('FILE_TOO_LARGE_FOR_TRANSFORM', `需要路径规范化的文件过大：${relPath}`)
}

function makeOrdinaryAdapter(relPath, absPath, sourceRoots, diagnostics) {
  if (relPath === 'profiles/tavern/cordis.patch.yml') {
    return bufferAdapter(async () => {
      const raw = await fs.readFile(absPath)
      if (raw.length > MAX_TRANSFORMED_FILE) failTooLarge(relPath)
      return Buffer.from(encodeCordisPatch(raw.toString('utf8'), sourceRoots), 'utf8')
    })
  }
  if (relPath === 'profile-data/tavern/storages/workspace.json') {
    return workspaceAdapter(absPath, sourceRoots, diagnostics, relPath)
  }
  if (/^profile-data\/tavern\/data\/plugins\/[^/]+\/\.tavern-entry\.mjs$/.test(relPath)) {
    return bufferAdapter(async () => {
      const raw = await fs.readFile(absPath)
      if (raw.length > MAX_TRANSFORMED_FILE) failTooLarge(relPath)
      return Buffer.from(encodeGeneratedText(raw.toString('utf8'), sourceRoots), 'utf8')
    })
  }
  return rawFileAdapter(absPath)
}

export async function scanPortableTree({
  dshHome, sourceRoots, keys, source = 'phone_upload', producer = {}, compat = {},
  vaultId = '', snapshotId = '',
}) {
  const diagnostics = emptyDiagnostics()
  const dirs = new Set()
  const entries = []
  const fileAdapters = new Map()
  const stat = await fs.stat(dshHome).catch(() => null)
  if (!stat || !stat.isDirectory()) {
    diagnostics.missingDshHome = true
    return { entries: [], directories: [], fileAdapters, diagnostics }
  }

  function addDir(relPath) {
    if (relPath && !dirs.has(relPath)) {
      dirs.add(relPath)
      entries.push({ type: 'dir', path: relPath })
    }
  }

  function addSpecial(relPath) {
    diagnostics.skippedSpecial.push(relPath)
  }

  async function addFile(relPath, adapter) {
    let size = 0
    const chunkIds = []
    for await (const chunk of adapter()) {
      size += chunk.length
      chunkIds.push(chunkIdFor(keys, chunk))
    }
    entries.push({ type: 'file', path: relPath, size, chunkIds })
    fileAdapters.set(relPath, adapter)
  }

  async function walkOrdinary(absDir, relDir, skipName) {
    addDir(relDir)
    for (const dirent of await readdirSorted(absDir)) {
      const rel = `${relDir}/${dirent.name}`
      if (skipName && skipName(rel, dirent)) continue
      const abs = path.join(absDir, dirent.name)
      if (dirent.isSymbolicLink()) { addSpecial(rel); continue }
      if (dirent.isDirectory()) {
        await walkOrdinary(abs, rel, skipName)
      } else if (dirent.isFile()) {
        const adapter = makeOrdinaryAdapter(rel, abs, sourceRoots, diagnostics)
        await addFile(rel, adapter)
      } else {
        addSpecial(rel)
      }
    }
  }

  async function collectFiles(absDir, relPrefix, out) {
    for (const dirent of await readdirSorted(absDir)) {
      const rel = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name
      const abs = path.join(absDir, dirent.name)
      if (dirent.isSymbolicLink()) { addSpecial(`profile-data/tavern/sessions/${rel}`); continue }
      if (dirent.isDirectory()) await collectFiles(abs, rel, out)
      else if (dirent.isFile()) {
        if (rel === 'session.lock' || path.posix.basename(rel) === 'session.lock') continue
        out.push({ rel, abs })
      } else addSpecial(`profile-data/tavern/sessions/${rel}`)
    }
  }

  async function walkSessions() {
    const rootAbs = path.join(dshHome, 'profile-data/tavern/sessions')
    let rootEntries
    try { rootEntries = await readdirSorted(rootAbs) } catch (error) {
      if (error?.code === 'ENOENT') return
      throw error
    }
    addDir('profile-data/tavern/sessions')
    for (const projectDirent of rootEntries) {
      const projectAbs = path.join(rootAbs, projectDirent.name)
      const projectRel = `profile-data/tavern/sessions/${projectDirent.name}`
      if (projectDirent.isSymbolicLink()) { addSpecial(projectRel); continue }
      if (!projectDirent.isDirectory()) { addSpecial(projectRel); continue }
      let sessionDirents
      try { sessionDirents = await readdirSorted(projectAbs) } catch { addSpecial(projectRel); continue }
      for (const sessionDirent of sessionDirents) {
        const sessionAbs = path.join(projectAbs, sessionDirent.name)
        const sessionRel = `${projectRel}/${sessionDirent.name}`
        if (sessionDirent.isSymbolicLink()) { addSpecial(sessionRel); continue }
        if (!sessionDirent.isDirectory()) { addSpecial(sessionRel); continue }
        const files = []
        await collectFiles(sessionAbs, '', files)
        const topLogs = files.filter(file => !file.rel.includes('/') && isSessionLogName(file.rel))
        let groupHeader = null
        for (const log of topLogs) {
          try {
            const buffer = await fs.readFile(log.abs)
            groupHeader = readSessionLogHeader(buffer, isZstdName(log.rel))
            if (groupHeader) break
          } catch { /* try next log */ }
        }
        if (!groupHeader) {
          diagnostics.unparsedSessions.push(sessionRel)
          await walkOrdinary(sessionAbs, sessionRel, (rel, dirent) => dirent.name === 'session.lock')
          continue
        }
        const syntheticBase = `profile-data/tavern/sessions/@session/${encodeDshSegment(groupHeader.id)}`
        for (const file of files) {
          const syntheticPath = `${syntheticBase}/${file.rel}`
          if (isSessionLogName(path.posix.basename(file.rel))) {
            const zstd = isZstdName(file.rel)
            const adapter = bufferAdapter(async () => {
              const buffer = await fs.readFile(file.abs)
              return rewriteSessionLog(buffer, { zstd, mode: 'encode', rootSet: sourceRoots })
            })
            await addFile(syntheticPath, adapter)
          } else {
            await addFile(syntheticPath, rawFileAdapter(file.abs))
          }
        }
      }
    }
  }

  // Whitelisted single files.
  for (const relPath of SCOPE_ROOT_FILES) {
    const abs = path.join(dshHome, relPath)
    let st
    try { st = await fs.lstat(abs) } catch (error) {
      if (error?.code === 'ENOENT') continue
      throw error
    }
    if (st.isSymbolicLink()) { addSpecial(relPath); continue }
    if (!st.isFile()) { addSpecial(relPath); continue }
    await addFile(relPath, makeOrdinaryAdapter(relPath, abs, sourceRoots, diagnostics))
  }

  // Whitelisted directory trees.
  for (const relDir of SCOPE_ROOT_DIRS) {
    if (relDir === 'profile-data/tavern/sessions') {
      await walkSessions()
      continue
    }
    const absDir = path.join(dshHome, relDir)
    let st
    try { st = await fs.lstat(absDir) } catch (error) {
      if (error?.code === 'ENOENT') continue
      throw error
    }
    if (st.isSymbolicLink()) { addSpecial(relDir); continue }
    if (!st.isDirectory()) { addSpecial(relDir); continue }
    let skipName
    if (relDir === 'profile-data/tavern/data') {
      skipName = (rel, dirent) => {
        const within = rel.slice(relDir.length + 1)
        return !within.includes('/') && (dirent.isFile() || dirent.isDirectory()) && DATA_TOP_LEVEL_EXCLUDES.has(within)
      }
    } else if (relDir === 'profile-data/tavern/storages') {
      skipName = (rel, dirent) => {
        const within = rel.slice(relDir.length + 1)
        return !within.includes('/') && dirent.isDirectory() && STORAGE_TOP_LEVEL_EXCLUDES.has(within)
      }
    }
    await walkOrdinary(absDir, relDir, skipName)
  }

  sortAndValidateEntries(entries)
  return { entries, directories: [...dirs], fileAdapters, diagnostics }
}

export async function createPortableManifest({
  dshHome, sourceRoots, keys, vaultId, snapshotId, source = 'phone_upload',
  producer = {}, compat = {}, createdAtClient,
}) {
  const scan = await scanPortableTree({
    dshHome, sourceRoots, keys, vaultId, snapshotId, source, producer, compat,
  })
  const manifest = buildManifest({
    entries: scan.entries,
    source,
    origin: {
      platform: process.platform === 'android' ? 'android' : process.platform,
      ...Object.fromEntries(sourceRoots.map(entry => [entry.role, entry.path])),
    },
    producer: {
      engineVersion: ENGINE_VERSION,
      ...producer,
    },
    compat: {
      dataSchemaVersion: 1,
      sessionFormatVersion: 4,
      minEngineVersion: ENGINE_VERSION,
      ...compat,
    },
    vaultId,
    snapshotId,
    createdAtClient,
  })
  return { ...scan, manifest }
}

/** Encode a file's path-bound content for upload; exported for tests / restore symmetry. */
export function encodeWorkspaceForWrite(parsed, sourceRoots) {
  return encodeWorkspaceJson(parsed, sourceRoots)
}

export function materializeWorkspaceForWrite(parsed, targetRoots) {
  return decodeWorkspaceJson(parsed, targetRoots)
}

export function materializeCordisForWrite(text, targetRoots) {
  return decodeCordisPatch(text, targetRoots)
}

export function materializeGeneratedForWrite(text, targetRoots) {
  return decodeGeneratedText(text, targetRoots)
}
