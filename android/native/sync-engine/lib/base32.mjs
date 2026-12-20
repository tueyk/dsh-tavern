import { SyncError } from './errors.mjs'

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const DECODE = new Map([...ALPHABET].map((ch, index) => [ch, index]))
DECODE.set('O', 0)
DECODE.set('I', 1)
DECODE.set('L', 1)

export function encodeBase32(bytes) {
  const input = Buffer.from(bytes)
  let value = 0
  let bits = 0
  let out = ''
  for (const byte of input) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      bits -= 5
      out += ALPHABET[(value >> bits) & 31]
      value &= (1 << bits) - 1
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31]
  return out
}

export function normalizeBase32(text) {
  if (typeof text !== 'string') throw new SyncError('RECOVERY_KEY_INVALID', '恢复密钥格式无效')
  return text.toUpperCase().replace(/[\s-]+/g, '')
}

export function decodeBase32(text) {
  const clean = normalizeBase32(text)
  let value = 0
  let bits = 0
  const bytes = []
  for (const ch of clean) {
    const digit = DECODE.get(ch)
    if (digit === undefined) throw new SyncError('RECOVERY_KEY_INVALID', '恢复密钥含无效字符')
    value = (value << 5) | digit
    bits += 5
    while (bits >= 8) {
      bits -= 8
      bytes.push((value >> bits) & 255)
      value &= (1 << bits) - 1
    }
  }
  if (bits >= 5 || value !== 0) throw new SyncError('RECOVERY_KEY_INVALID', '恢复密钥校验位无效')
  return Buffer.from(bytes)
}

export function formatBase32Groups(text, group = 4) {
  const clean = normalizeBase32(text)
  const parts = []
  for (let i = 0; i < clean.length; i += group) parts.push(clean.slice(i, i + group))
  return parts.join('-')
}
