import crypto from 'node:crypto'
import {
  CHUNK_EASY_MASK, CHUNK_HARD_MASK, CHUNK_MAX, CHUNK_MIN, CHUNK_TARGET,
} from './constants.mjs'

function buildGearTable() {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    const digest = crypto.createHash('sha256').update(`dsht-sync/gear/v1/${i}`).digest()
    table[i] = digest.readUInt32BE(0)
  }
  return table
}

const GEAR = buildGearTable()

/**
 * Deterministic content-defined chunking (Gear/FastCDC-style), version 1.
 * A Chunker instance is per file and must be finished with finish().
 * Each emitted chunk is a fresh Buffer of at most CHUNK_MAX bytes.
 */
export class Chunker {
  constructor() {
    this.buffer = Buffer.allocUnsafe(CHUNK_MAX)
    this.len = 0
    this.hash = 0
    this.finished = false
  }

  push(input) {
    if (this.finished) throw new Error('chunker already finished')
    const data = Buffer.isBuffer(input) ? input : Buffer.from(input)
    const out = []
    for (let i = 0; i < data.length; i++) {
      const byte = data[i]
      this.buffer[this.len++] = byte
      this.hash = ((this.hash << 1) + GEAR[byte]) >>> 0
      if (this.len >= CHUNK_MIN) {
        const mask = this.len < CHUNK_TARGET ? CHUNK_HARD_MASK : CHUNK_EASY_MASK
        if (this.len >= CHUNK_MAX || (this.hash & mask) === 0) {
          out.push(Buffer.from(this.buffer.subarray(0, this.len)))
          this.len = 0
          this.hash = 0
        }
      }
    }
    return out
  }

  finish() {
    if (this.finished) throw new Error('chunker already finished')
    this.finished = true
    if (this.len === 0) return []
    const out = Buffer.from(this.buffer.subarray(0, this.len))
    this.len = 0
    return [out]
  }
}

export function chunkBuffer(buffer) {
  const chunker = new Chunker()
  return [...chunker.push(buffer), ...chunker.finish()]
}

export async function* chunkFile(fileHandleOrPath, readSize = CHUNK_TARGET) {
  const { open } = await import('node:fs/promises')
  const handle = typeof fileHandleOrPath === 'string' ? await open(fileHandleOrPath, 'r') : fileHandleOrPath
  const ownHandle = typeof fileHandleOrPath === 'string'
  const chunker = new Chunker()
  const buf = Buffer.allocUnsafe(readSize)
  try {
    while (true) {
      const { bytesRead } = await handle.read(buf, 0, readSize, null)
      if (bytesRead === 0) break
      for (const chunk of chunker.push(buf.subarray(0, bytesRead))) yield chunk
    }
    for (const chunk of chunker.finish()) yield chunk
  } finally {
    if (ownHandle) await handle.close()
  }
}
