import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import test from 'node:test'
import {
  createVaultRecord, deriveSubkeys, encryptChunk, decryptChunk, chunkIdFor,
  encryptManifest, decryptManifest, unlockVaultRecord, validateVaultRecord,
} from '../lib/crypto.mjs'

test('vault record is a plaintext dataset marker', () => {
  const { record, vaultKey } = createVaultRecord()
  assert.equal(record.formatVersion, 1)
  assert.equal(record.plaintext, true)
  assert.equal(typeof record.vaultId, 'string')
  assert.equal(vaultKey.length, 32)
  validateVaultRecord(record)
  const opened = unlockVaultRecord(record)
  assert.equal(opened.vaultId, record.vaultId)
  assert.deepEqual(deriveSubkeys(record), {})
})

test('chunks are content-addressed plaintext; tampering fails', () => {
  const vaultId = crypto.randomUUID()
  const plaintext = Buffer.from('{"hello":"world"}\n'.repeat(2000))
  const { id, record } = encryptChunk(null, vaultId, plaintext)
  assert.match(id, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(id, crypto.createHash('sha256').update(plaintext).digest('base64url'))
  assert.deepEqual(record, plaintext)
  assert.equal(decryptChunk(null, vaultId, id, record).toString('utf8'), plaintext.toString('utf8'))
  assert.equal(chunkIdFor(null, plaintext), id)
  const corrupt = Buffer.from(record)
  corrupt[corrupt.length - 1] ^= 0xff
  assert.throws(() => decryptChunk(null, vaultId, id, corrupt), error => error.code === 'CHUNK_ID_MISMATCH')
  assert.throws(() => decryptChunk(null, vaultId, 'A'.repeat(43), record), error => error.code === 'CHUNK_ID_MISMATCH')
  assert.throws(() => encryptChunk(null, vaultId, Buffer.alloc(4 * 1024 * 1024 + 1)), error => error.code === 'CHUNK_TOO_LARGE')
})

test('empty and incompressible chunks round-trip', () => {
  const vaultId = crypto.randomUUID()
  for (const plain of [Buffer.alloc(0), crypto.randomBytes(4096)]) {
    const { id, record } = encryptChunk(null, vaultId, plain)
    assert.equal(decryptChunk(null, vaultId, id, record).toString('hex'), plain.toString('hex'))
  }
})

test('manifest is plaintext JSON bound to vault and snapshot', () => {
  const vaultId = crypto.randomUUID()
  const snapshotId = crypto.randomUUID()
  const manifest = {
    format: 'dsht-sync-snapshot', formatVersion: 1, vaultId, snapshotId,
    entries: [], summary: {},
  }
  const { bytes, sha256 } = encryptManifest(null, vaultId, snapshotId, manifest)
  const decoded = decryptManifest(null, vaultId, snapshotId, bytes)
  assert.deepEqual(decoded, manifest)
  assert.match(sha256, /^[0-9a-f]{64}$/)
  assert.match(bytes.toString('utf8'), /"format":"dsht-sync-snapshot"/)
  assert.throws(() => decryptManifest(null, vaultId, crypto.randomUUID(), bytes), error => error.code === 'MANIFEST_FORMAT_INVALID')
  const corrupt = Buffer.from(bytes)
  corrupt[corrupt.length - 1] ^= 0xff
  assert.throws(() => decryptManifest(null, vaultId, snapshotId, corrupt), error => error.code === 'MANIFEST_FORMAT_INVALID')
})
