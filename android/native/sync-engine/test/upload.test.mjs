import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { promises as fs } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { ApiClient } from '../lib/api-client.mjs'
import { createRootSet } from '../lib/bindings.mjs'
import { createVaultRecord } from '../lib/crypto.mjs'
import { ApiError, SyncError } from '../lib/errors.mjs'
import { buildManifest } from '../lib/manifest.mjs'
import {
  listCloudSnapshots, uploadSnapshot,
} from '../lib/sync.mjs'

const TOKEN = 'mock-token'
const ROOTS = {
  home: '/home/player', dshHome: '/srv/dsh-tavern', appRoot: '/srv/dsh-tavern/apps/dsh-tavern',
}

async function fixture(extra = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsht-upload-'))
  const dsh = path.join(root, 'real-dsh')
  async function put(rel, data) {
    const file = path.join(dsh, ...rel.split('/'))
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, data)
  }
  await put('.credentials.yaml', 'refs:\n  SECRET_KEY: "do-not-leak-credential"\n')
  await put('profile-data/tavern/data/index.json', '{"schemaVersion":1,"chats":[]}')
  await put('profile-data/tavern/data/chats/chat-a/head.json', '{"id":"chat-a"}')
  await put('profile-data/tavern/data/resources/cards/a.json', '{"name":"card-a"}')
  await put('profile-data/tavern/data/resources/worldbooks/w.json', '{"name":"worldbook-w"}')
  await put('profile-data/tavern/data/resources/presets/p.json', '{"name":"preset-p"}')
  for (const [rel, data] of Object.entries(extra)) await put(rel, data)
  return { root, dsh, put }
}

async function makeMockServer({ maxSnapshots = 10 } = {}) {
  const state = {
    chunks: new Map(),
    manifests: new Map(),
    snapshots: [],
    chunkPutAttempts: 0,
    chunkPutSuccess: new Map(),
    chunkPutFailAt: null,
    requests: [],
    clock: 0,
  }
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      const url = new URL(req.url, 'http://localhost')
      const p = url.pathname
      state.requests.push({ method: req.method, path: p })
      const json = (status, obj) => {
        const data = Buffer.from(JSON.stringify(obj))
        res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': data.length })
        res.end(data)
      }
      const send = (status, data, type = 'application/octet-stream') => {
        res.writeHead(status, { 'Content-Type': type, 'Content-Length': data.length })
        res.end(data)
      }
      try {
        if (req.headers.authorization !== `Bearer ${TOKEN}`) { json(401, { ok: false, error: { code: 'unauthorized', message: 'no' } }); return }
        if (req.method === 'GET' && p === '/v1/meta') { json(200, { ok: true, protocolVersion: 1, maxSnapshots }); return }
        if (req.method === 'GET' && p === '/v1/snapshots') {
          json(200, { ok: true, snapshots: state.snapshots.map(s => ({
            id: s.id, committedAt: new Date(s.committedAt).toISOString(), manifestSha256: s.manifestSha256,
            manifestSize: s.manifestSize, chunkCount: s.chunkIds.length, cipherBytes: s.cipherBytes,
          })) })
          return
        }
        let match = /^\/v1\/snapshots\/([^/]+)\/manifest$/.exec(p)
        if (req.method === 'GET' && match) {
          const snap = state.snapshots.find(s => s.id === match[1])
          if (!snap) { json(404, { ok: false, error: { code: 'snapshot_not_found', message: 'no' } }); return }
          send(200, snap.manifest)
          return
        }
        match = /^\/v1\/chunks\/([^/]+)$/.exec(p)
        if (match) {
          const id = match[1]
          if (req.method === 'PUT') {
            state.chunkPutAttempts++
            if (state.chunkPutFailAt !== null && state.chunkPutAttempts === state.chunkPutFailAt) {
              json(500, { ok: false, error: { code: 'injected_failure', message: 'injected chunk failure' } })
              return
            }
            const isNew = !state.chunks.has(id)
            if (isNew) state.chunks.set(id, body)
            state.chunkPutSuccess.set(id, (state.chunkPutSuccess.get(id) || 0) + 1)
            json(isNew ? 201 : 200, { ok: true, id })
            return
          }
          if (req.method === 'GET') {
            if (!state.chunks.has(id)) { json(404, { ok: false, error: { code: 'chunk_not_found', message: 'no' } }); return }
            send(200, state.chunks.get(id))
            return
          }
        }
        if (req.method === 'POST' && p === '/v1/chunks/present') {
          const ids = JSON.parse(body.toString()).ids
          json(200, { ok: true, present: ids.filter(id => state.chunks.has(id)) })
          return
        }
        match = /^\/v1\/manifests\/([^/]+)$/.exec(p)
        if (match && req.method === 'PUT') {
          const digest = crypto.createHash('sha256').update(body).digest('hex')
          if (digest !== match[1]) { json(400, { ok: false, error: { code: 'manifest_digest_mismatch', message: 'no' } }); return }
          const isNew = !state.manifests.has(digest)
          if (isNew) state.manifests.set(digest, body)
          json(isNew ? 201 : 200, { ok: true, sha256: digest })
          return
        }
        if (req.method === 'POST' && p === '/v1/snapshots') {
          const bodyObj = JSON.parse(body.toString())
          const existing = state.snapshots.find(s => s.id === bodyObj.id)
          if (existing) {
            const same = existing.manifestSha256 === bodyObj.manifestSha256 &&
              JSON.stringify([...existing.chunkIds].sort()) === JSON.stringify([...bodyObj.chunkIds].sort())
            if (same) { json(200, { ok: true, snapshot: { id: existing.id }, evicted: [], idempotent: true }); return }
            json(409, { ok: false, error: { code: 'snapshot_conflict', message: 'no' } }); return
          }
          if (!state.manifests.has(bodyObj.manifestSha256)) { json(404, { ok: false, error: { code: 'manifest_not_found', message: 'no' } }); return }
          const missing = bodyObj.chunkIds.filter(id => !state.chunks.has(id))
          if (missing.length) { json(404, { ok: false, error: { code: 'chunk_missing', message: 'no' } }); return }
          if (state.snapshots.length >= maxSnapshots) {
            const oldest = state.snapshots[0]
            if (!bodyObj.expectedEvict) { json(409, { ok: false, error: { code: 'evict_required', message: 'no', oldest: { id: oldest.id } } }); return }
            if (bodyObj.expectedEvict !== oldest.id) { json(409, { ok: false, error: { code: 'evict_changed', message: 'no', oldest: { id: oldest.id } } }); return }
          }
          const manifest = state.manifests.get(bodyObj.manifestSha256)
          const snap = {
            id: bodyObj.id, committedAt: ++state.clock, manifestSha256: bodyObj.manifestSha256,
            manifestSize: manifest.length, chunkIds: [...bodyObj.chunkIds].sort(),
            cipherBytes: bodyObj.chunkIds.reduce((sum, id) => sum + state.chunks.get(id).length, 0) + manifest.length,
            manifest,
          }
          state.snapshots.push(snap)
          const evicted = []
          while (state.snapshots.length > maxSnapshots) evicted.push(state.snapshots.shift())
          json(200, {
            ok: true,
            snapshot: { id: snap.id, committedAt: new Date(snap.committedAt).toISOString(), chunkCount: snap.chunkIds.length },
            evicted: evicted.map(s => ({ id: s.id, committedAt: new Date(s.committedAt).toISOString() })),
          })
          return
        }
        json(404, { ok: false, error: { code: 'not_found', message: 'no' } })
      } catch (error) {
        json(400, { ok: false, error: { code: 'bad_request', message: String(error.message || error) } })
      }
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    state, port, baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

async function withSetup(fn, { maxSnapshots = 10 } = {}) {
  const fx = await fixture()
  const mock = await makeMockServer({ maxSnapshots })
  const api = new ApiClient({ baseUrl: mock.baseUrl, token: TOKEN })
  const { record, vaultKey } = createVaultRecord()
  try {
    await fn({ fx, mock, api, record, vaultKey })
  } finally {
    api.close()
    await mock.close()
    await fs.rm(fx.root, { recursive: true, force: true })
  }
}

function sourceRoots() {
  return createRootSet(ROOTS)
}

test('upload stores all data and credentials in plaintext, then supports list and identical detection', async () => {
  await withSetup(async ({ fx, mock, api, record, vaultKey }) => {
    const first = await uploadSnapshot({
      api, vaultRecord: record, vaultKey, dshHome: fx.dsh, sourceRoots: sourceRoots(), source: 'vps_initial',
    })
    assert.equal(first.status, 'uploaded')
    assert.ok(first.uploadedChunks > 0)
    assert.equal(mock.state.snapshots.length, 1)
    const plainMarker = Buffer.from('do-not-leak-credential')
    let markerStored = false
    for (const [id, data] of mock.state.chunks) {
      assert.ok(!/^\S+$/.test(id) || id.length === 43)
      if (data.includes(plainMarker)) markerStored = true
    }
    assert.equal(markerStored, true)
    assert.ok(mock.state.manifests.size === 1)
    const listed = await listCloudSnapshots({ api, vaultRecord: record, vaultKey })
    assert.equal(listed.snapshots.length, 1)
    assert.equal(listed.snapshots[0].manifest.contentDigest, first.contentDigest)
    assert.equal(listed.snapshots[0].summary.cards, 1)
    const again = await uploadSnapshot({
      api, vaultRecord: record, vaultKey, dshHome: fx.dsh, sourceRoots: sourceRoots(),
    })
    assert.equal(again.status, 'identical')
    assert.equal(again.snapshotId, first.snapshot.id)
    assert.equal(mock.state.snapshots.length, 1)
    assert.equal(first.manifest.entries.some(entry => entry.path === '.credentials.yaml'), true)
  })
})

test('changed data uploads only new chunks; an interrupted upload resumes by missing chunk', async () => {
  await withSetup(async ({ fx, mock, api, record, vaultKey }) => {
    const big = Buffer.alloc(3 * 1024 * 1024 + 17)
    let x = 0x12345678
    for (let i = 0; i < big.length; i++) {
      x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0
      big[i] = x & 0xff
    }
    await fx.put('profile-data/tavern/data/assets/big.bin', big)
    mock.state.chunkPutFailAt = 2
    const snapshotId = crypto.randomUUID()
    const firstAttempt = uploadSnapshot({
      api, vaultRecord: record, vaultKey, dshHome: fx.dsh, sourceRoots: sourceRoots(), snapshotId,
    })
    await assert.rejects(firstAttempt, error => error instanceof ApiError && error.code === 'injected_failure')
    assert.equal(mock.state.snapshots.length, 0)
    assert.ok(mock.state.chunkPutSuccess.size >= 1)
    mock.state.chunkPutFailAt = null
    const resumed = await uploadSnapshot({
      api, vaultRecord: record, vaultKey, dshHome: fx.dsh, sourceRoots: sourceRoots(), snapshotId,
    })
    assert.equal(resumed.status, 'uploaded')
    assert.equal(mock.state.snapshots.length, 1)
    // Every chunk in the finished snapshot was PUT exactly once successfully; nothing re-uploaded.
    for (const id of resumed.manifest.entries.filter(e => e.type === 'file').flatMap(e => e.chunkIds)) {
      assert.equal(mock.state.chunkPutSuccess.get(id), 1, id)
    }
    const manifestId = resumed.snapshot.id
    // Changed data: only the changed file's chunks are uploaded.
    const beforePuts = mock.state.chunkPutAttempts
    await fx.put('profile-data/tavern/data/resources/cards/a.json', '{"name":"card-a-changed"}')
    const changed = await uploadSnapshot({
      api, vaultRecord: record, vaultKey, dshHome: fx.dsh, sourceRoots: sourceRoots(),
    })
    assert.equal(changed.status, 'uploaded')
    assert.ok(changed.uploadedChunks >= 1)
    const newPutIds = mock.state.requests.slice(-20)
    assert.ok(newPutIds.some(item => item.method === 'PUT' && item.path.startsWith('/v1/chunks/')))
    assert.ok(mock.state.chunkPutAttempts > beforePuts)
    assert.notEqual(changed.snapshot.id, manifestId)
    const listed = await listCloudSnapshots({ api, vaultRecord: record, vaultKey })
    assert.equal(listed.snapshots.length, 2)
  })
})

test('retention prompt is required at capacity and cancellation performs no writes', async () => {
  await withSetup(async ({ fx, mock, api, record, vaultKey }) => {
    const upload = (extra = {}) => uploadSnapshot({
      api, vaultRecord: record, vaultKey, dshHome: fx.dsh, sourceRoots: sourceRoots(), ...extra,
    })
    const one = await upload()
    await fx.put('profile-data/tavern/data/resources/cards/a.json', '{"name":"changed-1"}')
    const two = await upload()
    await fx.put('profile-data/tavern/data/resources/cards/a.json', '{"name":"changed-2"}')
    const prompts = []
    const attemptsBefore = mock.state.chunkPutAttempts
    const cancelled = await upload({ confirm: async prompt => { prompts.push(prompt); return false } })
    assert.equal(cancelled.status, 'cancelled')
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0].kind, 'evict')
    assert.equal(prompts[0].oldest.id, one.snapshot.id)
    assert.equal(mock.state.chunkPutAttempts, attemptsBefore)
    assert.equal(mock.state.snapshots.length, 2)
    await assert.rejects(upload(), error => error instanceof SyncError && error.code === 'CONFIRM_REQUIRED')
    const accepted = await upload({ confirm: async prompt => { prompts.push(prompt); return true } })
    assert.equal(accepted.status, 'uploaded')
    assert.equal(accepted.evicted[0].id, one.snapshot.id)
    assert.equal(mock.state.snapshots.length, 2)
    assert.equal(mock.state.snapshots.some(s => s.id === one.snapshot.id), false)
  }, { maxSnapshots: 2 })
})

test('warnings are based on baseline drop and require confirmation', async () => {
  await withSetup(async ({ fx, api, record, vaultKey }) => {
    const baseline = { summary: { chats: 2, cards: 1, worldbooks: 2, files: 100, bytes: 10_000_000 } }
    const prompts = []
    const result = await uploadSnapshot({
      api, vaultRecord: record, vaultKey, dshHome: fx.dsh, sourceRoots: sourceRoots(), baseline,
      confirm: async prompt => { prompts.push(prompt); return false },
    })
    assert.equal(result.status, 'cancelled')
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0].kind, 'warnings')
    assert.equal(prompts[0].warnings[0].kind, 'shrink')
    assert.ok(prompts[0].warnings[0].reasons.some(reason => reason.includes('字节')))
  })
})

test('listCloudSnapshots fetches manifests concurrently in bounded batches and preserves order', async () => {
  const { record } = createVaultRecord()
  const metas = Array.from({ length: 7 }, (_, index) => ({
    id: `snapshot-${String(index + 1).padStart(2, '0')}`,
    committedAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
  }))
  const manifests = new Map(metas.map(meta => [meta.id, Buffer.from(JSON.stringify(buildManifest({
    entries: [],
    source: 'pc_upload',
    vaultId: record.vaultId,
    snapshotId: meta.id,
    createdAtClient: meta.committedAt,
  })))]))
  let active = 0
  let maxActive = 0
  const api = {
    async getMeta() { return { protocolVersion: 1, maxSnapshots: 10 } },
    async listSnapshots() { return metas },
    async getSnapshotManifest(id) {
      active += 1
      maxActive = Math.max(maxActive, active)
      try {
        await new Promise(resolve => setTimeout(resolve, 20 + (metas.length - Number(id.slice(-2))) * 5))
        return manifests.get(id)
      } finally {
        active -= 1
      }
    },
  }
  const listed = await listCloudSnapshots({ api, vaultRecord: record, vaultKey: Buffer.alloc(32) })
  assert.deepEqual(listed.snapshots.map(item => item.meta.id), metas.map(meta => meta.id))
  assert.ok(maxActive > 1, `expected overlapping manifest downloads, saw max ${maxActive}`)
  assert.ok(maxActive <= 4, `expected at most 4 concurrent downloads, saw ${maxActive}`)
})
