import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { waitForStdinClose } from '../lib/cli.mjs'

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
