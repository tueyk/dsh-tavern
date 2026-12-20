import assert from 'node:assert/strict'
import test from 'node:test'
import { Chunker, chunkBuffer } from '../lib/chunker.mjs'
import { CHUNK_MAX, CHUNK_MIN } from '../lib/constants.mjs'

function prng(seed, length) {
  const out = Buffer.allocUnsafe(length)
  let x = seed >>> 0
  for (let i = 0; i < length; i++) {
    x ^= x << 13; x >>>= 0
    x ^= x >>> 17
    x ^= x << 5; x >>>= 0
    out[i] = x & 0xff
  }
  return out
}

test('chunk boundaries are deterministic and within bounds', () => {
  const input = prng(0x12345678, 8 * 1024 * 1024 + 123)
  const a = chunkBuffer(input)
  const b = chunkBuffer(input)
  assert.deepEqual(a.map(c => c.length), b.map(c => c.length))
  assert.equal(Buffer.concat(a).toString('hex'), input.toString('hex'))
  assert.ok(a.length > 3)
  for (const chunk of a.slice(0, -1)) {
    assert.ok(chunk.length >= CHUNK_MIN, `non-final chunk ${chunk.length} < min`)
    assert.ok(chunk.length <= CHUNK_MAX)
  }
  assert.ok(a.at(-1).length <= CHUNK_MAX)
})

test('stream input yields same chunks as one-shot input', () => {
  const input = prng(0xabcdef01, 6 * 1024 * 1024 + 77)
  const oneShot = chunkBuffer(input)
  const chunker = new Chunker()
  const streamed = []
  for (let i = 0; i < input.length; i += 131071) streamed.push(...chunker.push(input.subarray(i, i + 131071)))
  streamed.push(...chunker.finish())
  assert.deepEqual(streamed.map(c => c.length), oneShot.map(c => c.length))
  assert.equal(Buffer.concat(streamed).compare(input), 0)
})

test('max chunk bound is enforced even for degenerate input', () => {
  const chunks = chunkBuffer(Buffer.alloc(5 * 1024 * 1024, 0))
  assert.ok(chunks.every(c => c.length <= CHUNK_MAX))
  assert.equal(Buffer.concat(chunks).length, 5 * 1024 * 1024)
})

test('small insertion only changes local chunks (content-defined resync)', () => {
  const base = prng(0x77777777, 12 * 1024 * 1024)
  const before = chunkBuffer(base)
  const inserted = Buffer.concat([base.subarray(0, 5_123_456), Buffer.from('INSERTED-BYTES-1234'), base.subarray(5_123_456)])
  const after = chunkBuffer(inserted)
  const beforeSet = new Set(before.map(c => c.toString('base64')))
  const reused = after.filter(c => beforeSet.has(c.toString('base64'))).length
  assert.ok(reused / after.length > 0.5, `reused ${reused}/${after.length}`)
})
