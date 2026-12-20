import crypto from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'

export function sha256(data) {
  return crypto.createHash('sha256').update(data).digest()
}

export function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex')
}

export function b64url(data) {
  return Buffer.from(data).toString('base64url')
}

export function fromB64url(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) {
    throw new TypeError('invalid base64url')
  }
  return Buffer.from(text, 'base64url')
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Deterministic JSON: object keys sorted (code-point order), no whitespace. */
export function canonicalJson(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value))) {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return '[' + value.map(item => canonicalJson(item)).join(',') + ']'
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort()
    return '{' + keys.map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}'
  }
  throw new TypeError('value is not canonical-JSON serializable')
}

export function normalizeSlash(value) {
  return String(value).replaceAll('\\', '/').replace(/\/+$/, '') || '/'
}

/** Validate a manifest/LocalStore relative POSIX path. */
export function assertSafeRelPath(value) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError('empty path')
  }
  if (value.startsWith('/') || value.includes('\\') || value.includes('\0')) {
    throw new TypeError('unsafe path')
  }
  const parts = value.split('/')
  if (parts.some(part => part === '' || part === '.' || part === '..')) {
    throw new TypeError('unsafe path segment')
  }
  if (!value.isWellFormed?.()) {
    throw new TypeError('path is not valid UTF-8')
  }
  return value
}

export function joinRel(...parts) {
  return parts.filter(part => part !== '').join('/')
}

export function resolveUnder(root, relPath) {
  assertSafeRelPath(relPath)
  const base = path.resolve(root)
  const target = path.resolve(base, ...relPath.split('/'))
  if (target !== base && !target.startsWith(base + path.sep)) {
    throw new TypeError('path escapes root')
  }
  return target
}

export async function pathExists(target) {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

export async function atomicWriteFile(target, data, mode = 0o600) {
  const dir = path.dirname(target)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const tmp = `${target}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
  let handle
  try {
    handle = await fs.open(tmp, 'wx', mode)
    await handle.writeFile(data)
    await handle.sync()
    await handle.close()
    handle = null
    await fs.rename(tmp, target)
  } catch (error) {
    if (handle) await handle.close().catch(() => {})
    await fs.unlink(tmp).catch(() => {})
    throw error
  }
}

export function assertObjectKeys(value, allowed, name) {
  if (!isPlainObject(value)) throw new TypeError(`${name} must be an object`)
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new TypeError(`${name} has unknown field ${key}`)
  }
}

export function normalizeKdf(kdf) {
  return {
    name: kdf.name,
    params: {
      N: kdf.N ?? kdf.params?.N,
      r: kdf.r ?? kdf.params?.r,
      p: kdf.p ?? kdf.params?.p,
      keyLen: kdf.keyLen ?? kdf.params?.keyLen,
    },
    salt: kdf.salt,
  }
}
