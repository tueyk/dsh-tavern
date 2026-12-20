import path from 'node:path'
import { SyncError } from './errors.mjs'
import { isPlainObject } from './util.mjs'

export const ROOT_TOKENS = Object.freeze({
  home: '${HOME}',
  dshHome: '${DSH_HOME}',
  appRoot: '${APP_ROOT}',
})

const PATH_KEYS = new Set(['path', 'cwd', 'root', 'workspacePath'])
const WINDOWS_DRIVE = /^[A-Za-z]:[\\/]/
const WINDOWS_UNC = /^\\\\[^\\/]+[\\/][^\\/]+/

export function isWindowsPath(value) {
  return typeof value === 'string' && (WINDOWS_DRIVE.test(value) || WINDOWS_UNC.test(value))
}

export function isAbsolutePortablePath(value) {
  return typeof value === 'string' && value.length > 0
    && (value.startsWith('/') || value.startsWith('${') || isWindowsPath(value))
}

function toForward(value) {
  let out = String(value).replaceAll('\\', '/')
  if (/^[A-Za-z]:\/$/.test(out)) return out
  out = out.replace(/\/+$/, '')
  return out || '/'
}

function rootSuffix(value, entry, normalized) {
  const root = entry.path
  const cmp = entry.windows ? normalized.toLowerCase() : normalized
  const rootCmp = entry.windows ? root.toLowerCase() : root
  if (cmp === rootCmp) return ''
  if (rootCmp === '/') return normalized
  if (root.endsWith('/')) {
    return cmp.startsWith(rootCmp) ? normalized.slice(root.length - 1) : null
  }
  if (cmp.startsWith(rootCmp + '/')) return normalized.slice(root.length)
  return null
}

function assertAbsolute(name, value) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new SyncError('ROOT_INVALID', `${name} 不能为空`)
  }
  if (!value.startsWith('/') && !isWindowsPath(value)) {
    throw new SyncError('ROOT_INVALID', `${name} 必须是绝对路径`)
  }
  return value
}

/** Build a root set whose entries are sorted longest path first. */
export function createRootSet({ home, dshHome, appRoot }) {
  const entries = [
    { role: 'home', token: ROOT_TOKENS.home, raw: assertAbsolute('home', home) },
    { role: 'dshHome', token: ROOT_TOKENS.dshHome, raw: assertAbsolute('dshHome', dshHome) },
    { role: 'appRoot', token: ROOT_TOKENS.appRoot, raw: assertAbsolute('appRoot', appRoot) },
  ]
  const roots = entries.map(entry => ({
    role: entry.role,
    token: entry.token,
    path: toForward(entry.raw),
    windows: isWindowsPath(entry.raw),
  }))
  roots.sort((a, b) => b.path.length - a.path.length || a.role.localeCompare(b.role))
  return roots
}

export function rootObject(rootSet) {
  const out = {}
  for (const entry of rootSet) out[entry.role] = entry.path
  return out
}

export function encodePathPrefix(value, rootSet) {
  if (typeof value !== 'string' || !isAbsolutePortablePath(value)) return value
  const normalized = toForward(value)
  for (const entry of rootSet) {
    const suffix = rootSuffix(value, entry, normalized)
    if (suffix !== null) return entry.token + suffix
  }
  return value
}

export function materializeTokens(value, targetRootSet) {
  if (typeof value !== 'string') return value
  let out = value
  // Tokens are distinct; replace longer target paths first only matters after tokens become paths,
  // so simply replace each token exactly once.
  for (const entry of targetRootSet) out = out.split(entry.token).join(entry.path)
  // A Windows root has no leading slash, while a POSIX root does. A token after
  // `file://` must not gain a fourth slash when restored onto a POSIX device.
  out = out.replaceAll('file:////', 'file:///')
  return out
}

export function materializePathValue(value, targetRootSet) {
  return materializeFsPath(value, targetRootSet)
}

/** Materialize a plain filesystem path in the target root's native separator style. */
export function materializeFsPath(value, targetRootSet) {
  if (typeof value !== 'string') return value
  let out = value
  for (const entry of targetRootSet) {
    if (!out.includes(entry.token)) continue
    const style = entry.windows ? '\\' : '/'
    const rootPath = entry.windows ? entry.path.replaceAll('/', '\\') : entry.path
    const parts = out.split(entry.token)
    out = parts[0] + parts.slice(1).map(part => rootPath + part.replace(/[\\/]+/g, style)).join('')
  }
  return out
}

/** Replace source roots anywhere in a generated text file (e.g. .tavern-entry.mjs). */
export function replaceRootsAnywhere(text, sourceRootSet) {
  let out = text
  for (const entry of sourceRootSet) {
    const variants = new Set([entry.path])
    if (entry.windows) variants.add(entry.path.replaceAll('/', '\\'))
    for (const variant of variants) {
      const pattern = escapeRegExp(variant) + '((?:[\\/][^\\s"\'`<>()\\[\\]{},;]*)*)'
      const flags = entry.windows ? 'gi' : 'g'
      out = out.replace(new RegExp(pattern, flags), (match, tail) => entry.token + tail.replaceAll('\\', '/'))
    }
  }
  return out
}

export function materializeTokensAnywhere(text, targetRootSet) {
  return materializeTokens(text, targetRootSet)
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function mapJsonStrings(value, fn) {
  if (Array.isArray(value)) return value.map(item => mapJsonStrings(item, fn))
  if (isPlainObject(value)) {
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === 'string' && PATH_KEYS.has(key)) out[key] = fn(item)
      else out[key] = mapJsonStrings(item, fn)
    }
    return out
  }
  return value
}

export function encodeWorkspaceJson(value, sourceRootSet) {
  return mapJsonStrings(value, item => encodePathPrefix(item, sourceRootSet))
}

export function decodeWorkspaceJson(value, targetRootSet) {
  return mapJsonStrings(value, item => materializeFsPath(item, targetRootSet))
}

export function encodeCordisPatch(text, sourceRootSet) {
  return text.split('\n').map(line => {
    const cr = line.endsWith('\r') ? '\r' : ''
    const body = cr ? line.slice(0, -1) : line
    const match = /^(\s*(?:-\s+)?(?:name|path)\s*:\s*)(.*)$/.exec(body)
    if (!match) return line
    return match[1] + replaceRootsAnywhere(match[2], sourceRootSet) + cr
  }).join('\n')
}

export function decodeCordisPatch(text, targetRootSet) {
  return text.split('\n').map(line => {
    const cr = line.endsWith('\r') ? '\r' : ''
    const body = cr ? line.slice(0, -1) : line
    const match = /^(\s*(?:-\s+)?(?:name|path)\s*:\s*)(.*)$/.exec(body)
    if (!match) return line
    return match[1] + materializeTokensAnywhere(match[2], targetRootSet) + cr
  }).join('\n')
}

export function encodeGeneratedText(text, sourceRootSet) {
  return replaceRootsAnywhere(text, sourceRootSet)
}

export function decodeGeneratedText(text, targetRootSet) {
  return materializeTokensAnywhere(text, targetRootSet)
}

/** DSH session project directory key. Keep byte-for-byte semantics with dsh-session-persistence-jsonl. */
export function projectKey(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) throw new SyncError('SESSION_CWD_INVALID', '会话 cwd 为空')
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`
}

/** DSH session id -> safe path segment. */
export function encodeDshSegment(raw) {
  if (raw.length === 0) throw new SyncError('SESSION_ID_INVALID', '会话 id 为空')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += '~' + code.toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}

export function sessionProjectDirName(cwd) {
  if (cwd === undefined || cwd === null) return '_no-cwd'
  return projectKey(cwd)
}

export function joinPosixPath(dir, name) {
  return path.posix.join(dir, name)
}
