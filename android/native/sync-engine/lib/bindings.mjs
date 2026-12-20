import path from 'node:path'
import { SyncError } from './errors.mjs'
import { isPlainObject, normalizeSlash } from './util.mjs'

export const ROOT_TOKENS = Object.freeze({
  home: '${HOME}',
  dshHome: '${DSH_HOME}',
  appRoot: '${APP_ROOT}',
})

const PATH_KEYS = new Set(['path', 'cwd', 'root', 'workspacePath'])

function assertAbsolute(name, value) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new SyncError('ROOT_INVALID', `${name} 不能为空`)
  }
  if (!value.startsWith('/')) {
    throw new SyncError('ROOT_INVALID', `${name} 必须是绝对路径`)
  }
  return value
}

/** Build a root set whose entries are sorted longest path first. */
export function createRootSet({ home, dshHome, appRoot }) {
  const entries = [
    { role: 'home', token: ROOT_TOKENS.home, path: normalizeSlash(assertAbsolute('home', home)) },
    { role: 'dshHome', token: ROOT_TOKENS.dshHome, path: normalizeSlash(assertAbsolute('dshHome', dshHome)) },
    { role: 'appRoot', token: ROOT_TOKENS.appRoot, path: normalizeSlash(assertAbsolute('appRoot', appRoot)) },
  ]
  entries.sort((a, b) => b.path.length - a.path.length || a.role.localeCompare(b.role))
  return entries
}

export function rootObject(rootSet) {
  const out = {}
  for (const entry of rootSet) out[entry.role] = entry.path
  return out
}

export function encodePathPrefix(value, rootSet) {
  if (typeof value !== 'string' || !value.startsWith('/')) return value
  for (const entry of rootSet) {
    if (value === entry.path) return entry.token
    if (value.startsWith(entry.path + '/')) return entry.token + value.slice(entry.path.length)
  }
  return value
}

export function materializeTokens(value, targetRootSet) {
  if (typeof value !== 'string') return value
  let out = value
  // Tokens are distinct; replace longer target paths first only matters after tokens become paths,
  // so simply replace each token exactly once.
  for (const entry of targetRootSet) out = out.split(entry.token).join(entry.path)
  return out
}

export function materializePathValue(value, targetRootSet) {
  return materializeTokens(value, targetRootSet)
}

/** Replace source roots anywhere in a generated text file (e.g. .tavern-entry.mjs). */
export function replaceRootsAnywhere(text, sourceRootSet) {
  let out = text
  for (const entry of sourceRootSet) out = out.split(entry.path).join(entry.token)
  return out
}

export function materializeTokensAnywhere(text, targetRootSet) {
  return materializeTokens(text, targetRootSet)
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
  return mapJsonStrings(value, item => materializeTokens(item, targetRootSet))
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
