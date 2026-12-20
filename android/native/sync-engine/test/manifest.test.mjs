import assert from 'node:assert/strict'
import test from 'node:test'
import { buildManifest, contentDigestFor, summarizeEntries, validateManifestShape } from '../lib/manifest.mjs'

const entries = [
  { type: 'dir', path: 'profile-data/tavern/data' },
  { type: 'dir', path: 'profile-data/tavern/data/chats/chat-a' },
  { type: 'file', path: 'profile-data/tavern/data/chats/chat-a/head.json', size: 10, chunkIds: [] },
  { type: 'file', path: 'profile-data/tavern/data/resources/cards/a.json', size: 3, chunkIds: [] },
  { type: 'file', path: 'profile-data/tavern/data/resources/worldbooks/w.json', size: 4, chunkIds: [] },
  { type: 'file', path: 'profile-data/tavern/data/resources/presets/p.json', size: 5, chunkIds: [] },
  { type: 'file', path: 'profile-data/tavern/data/plugins/plug/x.js', size: 2, chunkIds: [] },
]

test('summary counts are derived from logical entries', () => {
  const summary = summarizeEntries(entries)
  assert.deepEqual(summary, { bytes: 24, files: 5, chats: 1, cards: 1, worldbooks: 1, presets: 1, plugins: 1 })
})

test('manifest content digest ignores time, source, origin and summary', () => {
  const a = buildManifest({ entries, source: 'vps_initial', origin: { home: '/a' }, producer: { x: 1 }, compat: { y: 1 } })
  const b = buildManifest({ entries: [...entries].reverse(), source: 'phone_upload', origin: { home: '/b' }, producer: { x: 2 }, compat: { y: 2, z: 3 }, createdAtClient: '2000-01-01T00:00:00.000Z' })
  assert.equal(a.contentDigest, b.contentDigest)
  assert.equal(a.contentDigest, contentDigestFor(entries))
  assert.notEqual(a.entries[0].path, 'profile-data/tavern/data/plugins/plug/x.js')
  assert.doesNotThrow(() => validateManifestShape(a))
  assert.equal(validateManifestShape(a).length, entries.length)
})

test('manifest validation rejects duplicates, unsafe paths and digest changes', () => {
  assert.throws(() => buildManifest({ entries: [...entries, entries[0]], source: 'x' }), error => error.code === 'MANIFEST_DUPLICATE_PATH')
  assert.throws(() => buildManifest({ entries: [{ type: 'file', path: '../escape', size: 0, chunkIds: [] }], source: 'x' }), error => error.name === 'TypeError')
  const m = buildManifest({ entries: structuredClone(entries), source: 'x' })
  m.entries[0].type = 'file'
  assert.throws(() => validateManifestShape(m), error => error.code === 'MANIFEST_INVALID')
  const m2 = buildManifest({ entries, source: 'x' })
  m2.entries[0].path = 'profile-data/tavern/data2'
  assert.throws(() => validateManifestShape(m2), error => error.code === 'MANIFEST_DIGEST_MISMATCH')
})
