import crypto from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { ApiClient } from './api-client.mjs'
import { createRootSet } from './bindings.mjs'
import {
  createVaultRecord, decryptManifest, deriveSubkeys, validateVaultRecord,
} from './crypto.mjs'
import { SyncError, fail } from './errors.mjs'
import { LocalSnapshotStore } from './local-store.mjs'
import {
  assertManifestCompatible, createCloudChunkRecordGetter, recoverInterruptedApply,
} from './restore.mjs'
import { performRestore } from './restore-flow.mjs'
import { listCloudSnapshots, uploadSnapshot } from './sync.mjs'
import { validateManifestShape } from './manifest.mjs'
import { b64url, fromB64url } from './util.mjs'

const RESTORE_CACHE_NAME = 'cloud-chunk-cache'

class LineChannel {
  constructor(input, output) {
    this.output = output
    this.queue = []
    this.waiters = []
    this.closed = false
    this.rl = readline.createInterface({ input, crlfDelay: Infinity })
    this.rl.on('line', line => {
      const waiter = this.waiters.shift()
      if (waiter) waiter(line)
      else this.queue.push(line)
    })
    this.rl.on('close', () => {
      this.closed = true
      while (this.waiters.length) this.waiters.shift()(null)
    })
  }

  nextLine() {
    if (this.queue.length) return Promise.resolve(this.queue.shift())
    if (this.closed) return Promise.resolve(null)
    return new Promise(resolve => this.waiters.push(resolve))
  }

  write(object) {
    this.output.write(JSON.stringify(object) + '\n')
  }

  close() {
    this.rl.close()
  }
}

// Android's process pipes can be closed underneath a blocked Java read when a child exits.
// Let the caller acknowledge the result by closing stdin before this process exits.
export async function waitForStdinClose(input = process.stdin, timeoutMs = 3000) {
  if (input.readableEnded || input.destroyed) return
  await new Promise(resolve => {
    let settled = false
    let timer = null
    const done = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      input.off('end', done)
      input.off('close', done)
      input.off('error', done)
      resolve()
    }
    timer = setTimeout(done, timeoutMs)
    input.once('end', done)
    input.once('close', done)
    input.once('error', done)
    input.resume?.()
  })
}

function vaultKeyFromInput(input) {
  let raw
  try { raw = fromB64url(input.vaultKey) } catch { fail('VAULT_KEY_INVALID', '主密钥格式无效') }
  if (raw.length !== 32) fail('VAULT_KEY_INVALID', '主密钥长度无效')
  return raw
}

function rootsFor(input) {
  if (!input.roots || typeof input.roots !== 'object') fail('INVALID_REQUEST', '缺少 roots（home/dshHome/appRoot）')
  try {
    return createRootSet({
      home: input.roots.home, dshHome: input.roots.dshHome, appRoot: input.roots.appRoot,
    })
  } catch (error) {
    if (error instanceof SyncError) throw error
    fail('INVALID_REQUEST', `roots 无效：${error?.message || error}`)
  }
}

async function getVaultFromRemote(api) {
  const record = await api.getVault()
  if (!record) fail('VAULT_NOT_FOUND', '云端 vault 尚未创建')
  try { return validateVaultRecord(record) } catch (error) {
    if (error instanceof SyncError) throw error
    fail('VAULT_RECORD_INVALID', '云端 vault 记录无效')
  }
}

async function resolveVault(input, api) {
  if (input.vault !== undefined && input.vault !== null) {
    try { return validateVaultRecord(input.vault) } catch (error) {
      if (error instanceof SyncError) throw error
      fail('VAULT_RECORD_INVALID', 'vault 记录无效')
    }
  }
  if (api) return getVaultFromRemote(api)
  fail('VAULT_REQUIRED', '需要 vault 记录或服务端连接')
}

function publicCloudMeta(meta) {
  return {
    id: meta.id, committedAt: meta.committedAt, manifestSha256: meta.manifestSha256,
    manifestSize: meta.manifestSize, chunkCount: meta.chunkCount, cipherBytes: meta.cipherBytes,
  }
}

export async function runEngineCli({ input, output, error = process.stderr } = {}) {
  const channel = new LineChannel(input, output)
  let api = null
  let confirmSeq = 0
  const writeEvent = event => channel.write({ type: 'event', ...event })
  const writeSecret = (name, value) => channel.write({ type: 'secret', name, value })

  async function askConfirm(fields) {
    const id = `confirm-${++confirmSeq}`
    channel.write({ type: 'event', event: 'confirm', id, ...fields })
    while (true) {
      const line = await channel.nextLine()
      if (line === null) return false
      let answer
      try { answer = JSON.parse(line) } catch { continue }
      if (answer?.type === 'cancel') return false
      if (answer?.type === 'confirm' && answer.id === id) return answer.ok === true
    }
  }

  const progress = event => writeEvent({ event: 'progress', ...event })

  async function dispatch(request) {
    if (!request || typeof request !== 'object' || typeof request.op !== 'string') {
      fail('INVALID_REQUEST', '请求缺少 op')
    }
    const needApi = Boolean(request.serverUrl && request.token)
    if ((request.serverUrl && !request.token) || (!request.serverUrl && request.token)) {
      fail('INVALID_REQUEST', 'serverUrl 与 token 必须同时提供')
    }
    if (needApi) {
      api = new ApiClient({ baseUrl: request.serverUrl, token: request.token })
    }
    if (request.op === 'vault-status') {
      if (!api) fail('INVALID_REQUEST', '缺少 serverUrl/token')
      let record
      try { record = await api.getVault() } catch (error) {
        if (error?.status === 404) record = null
        else throw error
      }
      return { exists: Boolean(record), vault: record }
    }
    if (request.op === 'setup') {
      if (!api) fail('INVALID_REQUEST', '缺少 serverUrl/token')
      let existing = null
      try { existing = await api.getVault() } catch (error) {
        if (error?.status !== 404) throw error
      }
      if (existing) {
        validateVaultRecord(existing)
        writeSecret('vaultKey', b64url(Buffer.alloc(32)))
        return { status: 'connected', vault: existing, plaintext: true }
      }
      const candidate = createVaultRecord()
      let record = candidate.record
      let created = true
      try {
        await api.putVault(record)
      } catch (error) {
        if (error?.status === 409) {
          record = await getVaultFromRemote(api)
          created = false
        } else throw error
      }
      writeSecret('vaultKey', b64url(Buffer.alloc(32)))
      return { status: created ? 'created' : 'connected', vault: record, plaintext: true }
    }
    if (request.op === 'unlock') {
      if (!api) fail('INVALID_REQUEST', '缺少 serverUrl/token')
      const record = await getVaultFromRemote(api)
      writeSecret('vaultKey', b64url(Buffer.alloc(32)))
      return { status: 'connected', vault: record, plaintext: true }
    }
    if (request.op === 'recover') {
      if (typeof request.journalPath !== 'string' || !request.journalPath) {
        fail('INVALID_REQUEST', '缺少 journalPath')
      }
      return recoverInterruptedApply({ journalPath: request.journalPath })
    }
    if (request.op === 'list') {
      const record = await resolveVault(request, api)
      const keys = deriveSubkeys(record, vaultKeyFromInput(request))
      const localStoreDir = request.localStoreDir || null
      let localBackups = []
      if (localStoreDir) {
        const localStore = new LocalSnapshotStore(localStoreDir)
        localBackups = (await localStore.listSnapshots()).map(meta => ({ ...meta, kind: 'local', compatible: true }))
      }
      let cloud = { meta: null, snapshots: [] }
      if (api) {
        const listed = await listCloudSnapshots({ api, vaultRecord: record, keys })
        cloud = {
          meta: listed.meta,
          snapshots: listed.snapshots.map(item => {
            if (item.unsupported) {
              return { ...publicCloudMeta(item.meta), compatible: false, errorCode: item.error?.code || 'UNSUPPORTED' }
            }
            let compatible = true
            let errorCode
            try { assertManifestCompatible(item.manifest) } catch (error) {
              if (error instanceof SyncError) { compatible = false; errorCode = error.code } else throw error
            }
            return {
              ...publicCloudMeta(item.meta), compatible,
              ...(compatible ? {
                summary: item.summary, contentDigest: item.contentDigest, source: item.manifest.source,
                createdAtClient: item.manifest.createdAtClient,
              } : { errorCode }),
            }
          }),
        }
      }
      return {
        snapshots: cloud.snapshots, localBackups, visibleLocalBackupId: request.visibleLocalBackupId || null,
        meta: cloud.meta,
      }
    }
    if (request.op === 'upload') {
      if (!api) fail('INVALID_REQUEST', '缺少 serverUrl/token')
      const record = await resolveVault(request, api)
      const keys = deriveSubkeys(record, vaultKeyFromInput(request))
      const roots = rootsFor(request)
      const dshHome = request.scanRoot || request.roots.dshHome
      const result = await uploadSnapshot({
        api, vaultRecord: record, keys, dshHome, sourceRoots: roots,
        source: request.source || 'phone_upload', producer: request.producer || {},
        compat: request.compat || {}, baseline: request.baseline || null,
        onProgress: event => progress(event),
        confirm: async prompt => {
          const fields = { ...prompt }
          return askConfirm(fields)
        },
      })
      if (result.status === 'identical') {
        return {
          status: 'identical', matched: result.matched, snapshotId: result.snapshotId,
          summary: result.manifest.summary, contentDigest: result.manifest.contentDigest,
          diagnostics: result.diagnostics,
        }
      }
      if (result.status === 'cancelled') {
        return { status: 'cancelled', reason: result.reason, diagnostics: result.diagnostics }
      }
      return {
        status: 'uploaded', snapshot: result.snapshot, evicted: result.evicted,
        summary: result.summary, contentDigest: result.contentDigest,
        diagnostics: result.diagnostics, uploadedChunks: result.uploadedChunks,
        uploadedBytes: result.uploadedBytes,
      }
    }
    if (request.op === 'restore') {
      if (!['cloud', 'local'].includes(request.sourceKind)) fail('INVALID_REQUEST', 'sourceKind 必须是 cloud 或 local')
      const record = await resolveVault(request, api)
      const keys = deriveSubkeys(record, vaultKeyFromInput(request))
      if (!request.localStoreDir) fail('INVALID_REQUEST', '缺少 localStoreDir')
      const localStore = new LocalSnapshotStore(request.localStoreDir)
      await localStore.init()
      const sourceKind = request.sourceKind
      let manifest
      let sourceId
      let getChunkRecord
      if (sourceKind === 'cloud') {
        if (!api) fail('INVALID_REQUEST', '从云端恢复需要 serverUrl/token')
        sourceId = request.snapshotId
        if (typeof sourceId !== 'string' || !sourceId) fail('INVALID_REQUEST', '缺少 snapshotId')
        const bytes = await api.getSnapshotManifest(sourceId)
        manifest = decryptManifest(keys, record.vaultId, sourceId, bytes)
        validateManifestShape(manifest)
        const cacheDir = request.downloadCacheDir || path.join(request.localStoreDir, '..', RESTORE_CACHE_NAME, sourceId)
        getChunkRecord = createCloudChunkRecordGetter({ api, cacheDir })
      } else {
        sourceId = request.localBackupId || request.sourceId
        if (typeof sourceId !== 'string' || !sourceId) fail('INVALID_REQUEST', '缺少 localBackupId')
        manifest = await localStore.getManifest({ id: sourceId, keys, vaultId: record.vaultId })
        getChunkRecord = chunkId => localStore.getChunkRecord(sourceId, chunkId)
      }
      const roots = rootsFor(request)
      const targetDshHome = request.targetDshHome || request.roots.dshHome
      let workDir = request.workDir
      if (!workDir) {
        if (!request.workRoot) fail('INVALID_REQUEST', '缺少 workDir 或 workRoot')
        workDir = path.join(request.workRoot, `restore-${crypto.randomUUID()}`)
      }
      const result = await performRestore({
        targetDshHome, targetRoots: roots, keys, vaultId: record.vaultId, manifest,
        sourceKind, sourceId, localStore,
        visibleLocalBackupId: request.visibleLocalBackupId || null,
        getChunkRecord, workDir,
        journalPath: request.journalPath || null,
        rollbackDir: request.rollbackDir || null,
        onProgress: event => progress(event),
      })
      return result
    }
    fail('UNKNOWN_OP', `未知操作：${request.op}`)
  }

  let result
  try {
    const first = await channel.nextLine()
    if (first === null) fail('INVALID_REQUEST', '没有输入请求')
    let request
    try { request = JSON.parse(first) } catch { fail('INVALID_REQUEST', '输入不是有效 JSON') }
    const data = await dispatch(request)
    result = { type: 'result', ok: true, data }
  } catch (caught) {
    let errorInfo
    if (caught instanceof SyncError) {
      errorInfo = { code: caught.code, message: caught.message, ...(caught.details !== undefined ? { details: caught.details } : {}) }
      try { error.write(`[dsht-sync] ${caught.code}: ${caught.message}\n`) } catch { /* ignore */ }
    } else {
      const detail = String(caught?.message || caught || '').slice(0, 300)
      errorInfo = { code: 'INTERNAL_ERROR', message: detail ? `同步引擎内部错误：${detail}` : '同步引擎内部错误' }
      try { error.write(`[dsht-sync] unexpected error: ${caught?.stack || caught}\n`) } catch { /* ignore */ }
    }
    result = { type: 'result', ok: false, error: errorInfo }
  } finally {
    try { channel.write(result) } catch { /* output closed */ }
    if (api) api.close()
    channel.close()
  }
  if (process.env.DSHT_SYNC_WAIT_STDIN_EOF === '1') await waitForStdinClose()
  return result.ok ? 0 : 1
}
