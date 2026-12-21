import zlib from 'node:zlib'
import { SyncError, fail } from './errors.mjs'
import { encodePathPrefix, isAbsolutePortablePath, materializeFsPath } from './bindings.mjs'

export const SESSION_LOG_NAME = /^session\.v(\d+)\.jsonl(\.zstd)?$/

export function isSessionLogName(name) {
  return SESSION_LOG_NAME.test(name)
}

export function isZstdName(name) {
  return /\.zstd$/.test(name)
}

export function zstdCompress(data) {
  if (typeof zlib.zstdCompressSync !== 'function') {
    fail('ZSTD_UNAVAILABLE', '当前 Node 不支持 zstd')
  }
  const opts = {}
  if (zlib.constants?.ZSTD_c_checksumFlag !== undefined) {
    opts.params = { [zlib.constants.ZSTD_c_checksumFlag]: 1 }
  }
  try {
    return zlib.zstdCompressSync(data, opts)
  } catch (error) {
    if (opts.params) {
      try { return zlib.zstdCompressSync(data) } catch { /* fall through */ }
    }
    fail('ZSTD_FAILED', `zstd 压缩失败：${error?.message || error}`)
  }
}

export function zstdDecompress(data) {
  if (typeof zlib.zstdDecompressSync !== 'function') {
    fail('ZSTD_UNAVAILABLE', '当前 Node 不支持 zstd')
  }
  try {
    return zlib.zstdDecompressSync(data)
  } catch (error) {
    fail('ZSTD_FAILED', `zstd 解压失败：${error?.message || error}`)
  }
}

function decodeBuffer(buffer, zstd) {
  const raw = Buffer.from(buffer)
  return zstd ? zstdDecompress(raw) : raw
}

/**
 * DSH reads the header from the first Zstandard frame alone and requires it to be exactly
 * one newline-terminated JSONL record; event records live in later frames. Keep those frame
 * boundaries when re-encoding, otherwise the host treats the session log as corrupt.
 */
function encodeZstdSessionLog(headerLine, body) {
  const frames = [zstdCompress(Buffer.from(headerLine, 'utf8'))]
  if (body.length > 0) frames.push(zstdCompress(Buffer.from(body, 'utf8')))
  return Buffer.concat(frames)
}

function splitFirstLine(text) {
  const index = text.indexOf('\n')
  if (index < 0) return { first: text, rest: '' }
  return { first: text.slice(0, index), rest: text.slice(index) }
}

function parseHeaderLine(line) {
  let header
  try { header = JSON.parse(line) } catch { fail('SESSION_LOG_INVALID', '会话日志头不是有效 JSON') }
  if (!header || header.type !== 'session' || typeof header.id !== 'string' || header.id.length === 0) {
    fail('SESSION_LOG_INVALID', '会话日志头缺少 type/id')
  }
  if (header.cwd !== undefined && typeof header.cwd !== 'string') {
    fail('SESSION_LOG_INVALID', '会话日志头 cwd 无效')
  }
  return header
}

export function readSessionLogHeader(buffer, zstd = false) {
  const text = decodeBuffer(buffer, zstd).toString('utf8')
  const { first } = splitFirstLine(text)
  return parseHeaderLine(first)
}

/**
 * mode='encode' replaces source roots with tokens; mode='decode' materializes target roots.
 * Only the first (header) line is parsed and re-serialized; every other line is byte-preserved after UTF-8 decode.
 * Zstandard output always uses a standalone header frame followed by an event frame (when events exist).
 */
export function rewriteSessionLog(buffer, { zstd = false, mode, rootSet }) {
  const text = decodeBuffer(buffer, zstd).toString('utf8')
  const { first, rest } = splitFirstLine(text)
  const header = parseHeaderLine(first)
  if (typeof header.cwd === 'string') {
    header.cwd = mode === 'encode'
      ? encodePathPrefix(header.cwd, rootSet)
      : materializeFsPath(header.cwd, rootSet)
    if (header.cwd === '') header.cwd = undefined
  }
  const headerLine = JSON.stringify(header) + '\n'
  let body = rest.startsWith('\n') ? rest.slice(1) : rest
  if (body.length > 0 && !body.endsWith('\n')) body += '\n'
  if (!zstd) return Buffer.from(headerLine + body, 'utf8')
  return encodeZstdSessionLog(headerLine, body)
}

export function validateSessionLogBuffer(buffer, { zstd = false } = {}) {
  const header = readSessionLogHeader(buffer, zstd)
  if (header.cwd !== undefined && !isAbsolutePortablePath(header.cwd)) {
    throw new SyncError('SESSION_LOG_INVALID', '会话日志头 cwd 不是绝对路径')
  }
  return header
}
