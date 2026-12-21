import test from 'node:test'
import assert from 'node:assert/strict'
import { createRootSet } from '../lib/bindings.mjs'
import { rewriteSessionLog, zstdCompress, zstdDecompress } from '../lib/sessions.mjs'
import { splitZstdFrames } from './zstd-frames.mjs'

const SOURCE_ROOTS = createRootSet({
  home: '/home/player',
  dshHome: '/home/player/.dsh-tavern',
  appRoot: '/home/player/.dsh-tavern/apps/dsh-tavern',
})
const TARGET_ROOTS = createRootSet({
  home: 'C:\\Users\\player',
  dshHome: 'C:\\Users\\player\\.dsh-tavern',
  appRoot: 'C:\\Users\\player\\.dsh-tavern\\apps\\dsh-tavern',
})

function headerLine(cwd) {
  return JSON.stringify({ type: 'session', version: 4, id: 'session-frame-test', createdAt: 1, cwd, isSeeded: false, delegationDepth: 0 })
}

function assertIndependentHeaderFrame(frame) {
  const text = zstdDecompress(frame).toString('utf8')
  assert.ok(text.length > 0)
  assert.equal(text.indexOf('\n'), text.length - 1, '第一帧必须恰好是一行 header')
}

test('legacy single-frame zstd log is re-encoded as header frame plus event frame', () => {
  const cwd = '/home/player/.dsh-tavern/profile-data/tavern/data'
  const events = '{"type":"message","text":"hello"}\n{"type":"message","text":"still here"}\n'
  const legacy = zstdCompress(Buffer.from(`${headerLine(cwd)}\n${events}`, 'utf8'))
  assert.equal(splitZstdFrames(legacy).length, 1, '输入应为旧式单帧')

  const encoded = rewriteSessionLog(legacy, { zstd: true, mode: 'encode', rootSet: SOURCE_ROOTS })
  const frames = splitZstdFrames(encoded)
  assert.equal(frames.length, 2)
  assertIndependentHeaderFrame(frames[0])
  const header = JSON.parse(zstdDecompress(frames[0]).toString('utf8').trimEnd())
  assert.equal(header.cwd, '${DSH_HOME}/profile-data/tavern/data')
  assert.equal(zstdDecompress(frames[1]).toString('utf8'), events)
  assert.equal(zstdDecompress(encoded).toString('utf8'), zstdDecompress(frames[0]).toString('utf8') + events)

  const decoded = rewriteSessionLog(encoded, { zstd: true, mode: 'decode', rootSet: TARGET_ROOTS })
  const decodedFrames = splitZstdFrames(decoded)
  assert.equal(decodedFrames.length, 2)
  assertIndependentHeaderFrame(decodedFrames[0])
  const decodedHeader = JSON.parse(zstdDecompress(decodedFrames[0]).toString('utf8').trimEnd())
  assert.equal(decodedHeader.cwd, 'C:\\Users\\player\\.dsh-tavern\\profile-data\\tavern\\data')
  assert.equal(zstdDecompress(decodedFrames[1]).toString('utf8'), events)
})

test('canonical multi-frame zstd log keeps frame boundaries on rewrite', () => {
  const cwd = '/home/player/Documents/workspace'
  const events = '{"type":"message","text":"one"}\n{"type":"message","text":"two"}\n'
  const canonical = Buffer.concat([
    zstdCompress(Buffer.from(headerLine(cwd) + '\n', 'utf8')),
    zstdCompress(Buffer.from('{"type":"message","text":"one"}\n', 'utf8')),
    zstdCompress(Buffer.from('{"type":"message","text":"two"}\n', 'utf8')),
  ])
  assert.equal(splitZstdFrames(canonical).length, 3)
  const encoded = rewriteSessionLog(canonical, { zstd: true, mode: 'encode', rootSet: SOURCE_ROOTS })
  const frames = splitZstdFrames(encoded)
  assert.equal(frames.length, 2)
  assertIndependentHeaderFrame(frames[0])
  assert.equal(zstdDecompress(frames[1]).toString('utf8'), events)
})

test('header-only and newline-less zstd logs produce a single header frame', () => {
  const cwd = '/home/player/.dsh-tavern/profile-data/tavern/data'
  const headerOnly = zstdCompress(Buffer.from(headerLine(cwd), 'utf8'))
  const encoded = rewriteSessionLog(headerOnly, { zstd: true, mode: 'encode', rootSet: SOURCE_ROOTS })
  const frames = splitZstdFrames(encoded)
  assert.equal(frames.length, 1)
  assertIndependentHeaderFrame(frames[0])
  const text = zstdDecompress(frames[0]).toString('utf8')
  assert.equal(text.endsWith('\n'), true)
  assert.equal(JSON.parse(text).cwd, '${DSH_HOME}/profile-data/tavern/data')
})

test('event text without a trailing newline is terminated so the frame ends on a record boundary', () => {
  const cwd = '/home/player/.dsh-tavern/profile-data/tavern/data'
  const input = zstdCompress(Buffer.from(`${headerLine(cwd)}\n{"type":"message","text":"tail"}`, 'utf8'))
  const encoded = rewriteSessionLog(input, { zstd: true, mode: 'encode', rootSet: SOURCE_ROOTS })
  const frames = splitZstdFrames(encoded)
  assert.equal(frames.length, 2)
  assertIndependentHeaderFrame(frames[0])
  assert.equal(zstdDecompress(frames[1]).toString('utf8'), '{"type":"message","text":"tail"}\n')
})
