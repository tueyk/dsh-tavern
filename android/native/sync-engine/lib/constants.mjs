export const ENGINE_VERSION = '0.1.0'
export const PROTOCOL_VERSION = 1

export const SNAPSHOT_FORMAT = 'dsht-sync-snapshot'
export const SNAPSHOT_FORMAT_VERSION = 1
export const PATH_BINDING_VERSION = 1
export const CHUNKER_VERSION = 1

export const CHUNK_MAGIC = Buffer.from('DSC1', 'ascii')
export const MANIFEST_MAGIC = Buffer.from('DSM1', 'ascii')

export const CHUNK_MIN = 256 * 1024
export const CHUNK_TARGET = 1024 * 1024
export const CHUNK_MAX = 4 * 1024 * 1024
export const CHUNK_HARD_MASK = 0x1fffff // 21 bits before target size
export const CHUNK_EASY_MASK = 0x7ffff // 19 bits after target size

export const MANIFEST_MAX_CIPHERTEXT = 8 * 1024 * 1024
export const MAX_SNAPSHOTS = 10

export const CHUNK_RECORD_MAX = CHUNK_MAX + 64
export const CHUNK_RECORD_HEADER = 4 + 1 + 12
export const CHUNK_RECORD_TAG = 16

export const RECOVERY_KEY_BYTES = 20
export const RECOVERY_CHECKSUM_BYTES = 2
export const RECOVERY_KEY_TEXT_LENGTH = 36

export const KDF_DEFAULT = Object.freeze({
  name: 'scrypt',
  N: 2 ** 15,
  r: 8,
  p: 1,
  keyLen: 32,
  saltLen: 16,
})

export const KDF_MAX_MEMORY = 256 * 1024 * 1024

export const KEYS = Object.freeze({
  vaultAad: 'dsht-vault-v1',
  chunkDomain: 'dsht-chunk-v1',
  hkdfPrefix: 'dsht-sync/v1',
  manifestAad: 'DSM1',
  chunkAad: 'DSC1',
  recoveryChecksum: 'dsht-rk-v1',
})
