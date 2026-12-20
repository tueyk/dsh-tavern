import crypto from 'node:crypto'
import {
  CHUNK_MAX, ENGINE_VERSION, MANIFEST_MAX_CIPHERTEXT, PATH_BINDING_VERSION,
  SNAPSHOT_FORMAT, SNAPSHOT_FORMAT_VERSION, CHUNKER_VERSION,
} from './constants.mjs'
import { fail } from './errors.mjs'
import { canonicalJson, isPlainObject, sha256, sha256Hex } from './util.mjs'

// Plaintext storage mode (2026-12-20): snapshots are stored without encryption.
// Chunk IDs are content hashes and manifests are ordinary JSON. Names are kept from the
// original engine API so callers do not need to carry key material around.

export function createVaultRecord() {
  const record = {
    formatVersion: 1,
    vaultId: crypto.randomUUID(),
    plaintext: true,
    createdAt: new Date().toISOString(),
  }
  return { record, vaultKey: Buffer.alloc(32) }
}

export function validateVaultRecord(record) {
  if (!isPlainObject(record) || record.formatVersion !== 1 || typeof record.vaultId !== 'string' || !record.vaultId) {
    fail('VAULT_RECORD_INVALID', '存档库记录格式不受支持')
  }
  return record
}

export function unlockVaultRecord(record) {
  validateVaultRecord(record)
  return { vaultId: record.vaultId, vaultKey: Buffer.alloc(32) }
}

export function deriveSubkeys(record) {
  validateVaultRecord(record)
  return {}
}

export function chunkIdFor(keys, plaintext) {
  return sha256(Buffer.from(plaintext)).toString('base64url')
}

export function encryptChunk(keys, vaultId, plaintext) {
  const raw = Buffer.from(plaintext)
  if (raw.length > CHUNK_MAX) fail('CHUNK_TOO_LARGE', '块超过大小上限')
  return { id: chunkIdFor(keys, raw), record: raw }
}

export function decryptChunk(keys, vaultId, expectedId, record) {
  const plain = Buffer.from(record)
  if (plain.length > CHUNK_MAX) fail('CHUNK_TOO_LARGE', '块超过大小上限')
  if (typeof expectedId !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(expectedId)) {
    fail('CHUNK_ID_INVALID', '块 ID 格式无效')
  }
  if (chunkIdFor(keys, plain) !== expectedId) fail('CHUNK_ID_MISMATCH', '块内容与块 ID 不一致')
  return plain
}

export function encryptManifest(keys, vaultId, snapshotId, manifest) {
  const bytes = Buffer.from(canonicalJson(manifest), 'utf8')
  if (bytes.length > MANIFEST_MAX_CIPHERTEXT) fail('MANIFEST_TOO_LARGE', '清单超过大小上限')
  return { bytes, sha256: sha256Hex(bytes) }
}

export function decryptManifest(keys, vaultId, snapshotId, bytes) {
  let manifest
  try { manifest = JSON.parse(Buffer.from(bytes).toString('utf8')) } catch { fail('MANIFEST_FORMAT_INVALID', '清单不是有效的 JSON') }
  if (!isPlainObject(manifest) || manifest.formatVersion !== SNAPSHOT_FORMAT_VERSION ||
      manifest.vaultId !== vaultId || manifest.snapshotId !== snapshotId ||
      manifest.format !== SNAPSHOT_FORMAT) {
    fail('MANIFEST_FORMAT_INVALID', '清单与存档库不匹配')
  }
  return manifest
}

export const CRYPTO_VERSION_INFO = Object.freeze({
  engineVersion: ENGINE_VERSION,
  snapshotFormatVersion: SNAPSHOT_FORMAT_VERSION,
  pathBindingVersion: PATH_BINDING_VERSION,
  chunkerVersion: CHUNKER_VERSION,
})
