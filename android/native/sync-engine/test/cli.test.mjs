import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runEngineCli, waitForStdinClose } from '../lib/cli.mjs'

test('engine result handshake waits until the caller closes stdin', async () => {
  const input = new PassThrough()
  let finished = false
  const waiting = waitForStdinClose(input, 5000).then(() => { finished = true })
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(finished, false)
  input.end()
  await waiting
  assert.equal(finished, true)
})

test('unexpected engine errors keep their detail and stack', async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  const error = new PassThrough()
  let stdout = ''
  let stderr = ''
  output.on('data', chunk => { stdout += chunk })
  error.on('data', chunk => { stderr += chunk })
  const directory = mkdtempSync(path.join(os.tmpdir(), 'dsht-sync-cli-'))
  try {
    input.end(JSON.stringify({ op: 'recover', journalPath: directory }) + '\n')
    await runEngineCli({ input, output, error })
    const result = stdout.trim().split('\n')
      .map(line => JSON.parse(line))
      .find(item => item.type === 'result')
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'INTERNAL_ERROR')
    assert.match(result.error.message, /^同步引擎内部错误：/)
    assert.match(stderr, /unexpected error/)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
