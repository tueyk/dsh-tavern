import assert from 'node:assert/strict'
import test from 'node:test'

import { openTavernSettings } from './fixtures/tavern-settings-browser.mjs'

const section = 'dsh-tavern: cloud archive settings section'
const list = { snapshots: [], localBackups: [], baseline: null, visibleLocalBackupId: null }
const statusOf = job => ({
  supported: true, host: 'cli', configured: true, serverUrl: 'https://cloud.example.invalid',
  baseline: null, visibleLocalBackupId: null, job,
})

test('云端存档：重新进入设置不重复显示已结束的旧任务结果', async t => {
  const oldJob = {
    jobId: 'old-restore', op: 'restore', status: 'succeeded', phase: 'done',
    result: { status: 'restored' }, createdAt: '2026-12-22T10:04:14.000Z',
    finishedAt: '2026-12-22T10:07:24.000Z', updatedAt: '2026-12-22T10:07:28.000Z',
  }
  const calls = []
  const { page } = await openTavernSettings(t, {
    section,
    respond(method) {
      calls.push(method)
      if (method === 'cloudArchiveStatus') return statusOf(oldJob)
      if (method === 'cloudArchiveList') return list
    },
  })
  await page.getByRole('button', { name: '更换访问令牌', exact: true }).waitFor()
  await page.getByText('还没有云端存档。', { exact: true }).waitFor()
  assert.equal(await page.getByText('恢复完成，酒馆数据已替换。', { exact: true }).count(), 0)
  assert.equal(calls.includes('cloudArchiveJob'), false, '已结束的任务不应继续轮询或显示为当前状态')
})

test('云端存档：进行中的任务仍显示进度，完成后只提示一次', async t => {
  const activeJob = {
    jobId: 'live-restore', op: 'restore', status: 'running', phase: 'running', cancellable: true,
    progress: { phase: 'apply' }, createdAt: '2026-12-23T09:00:00.000Z', updatedAt: '2026-12-23T09:00:01.000Z',
  }
  const doneJob = {
    ...activeJob, status: 'succeeded', phase: 'done', cancellable: false, result: { status: 'restored' },
    finishedAt: '2026-12-23T09:00:02.000Z', updatedAt: '2026-12-23T09:00:03.000Z',
  }
  let polls = 0
  const { page } = await openTavernSettings(t, {
    section,
    respond(method) {
      if (method === 'cloudArchiveStatus') return statusOf(activeJob)
      if (method === 'cloudArchiveList') return list
      if (method === 'cloudArchiveJob') {
        polls += 1
        return { job: polls < 2 ? activeJob : doneJob, runtimeGeneration: 'cloud-archive-live-restore' }
      }
    },
  })
  await page.getByText('正在替换酒馆数据…', { exact: true }).waitFor()
  await page.getByText('恢复完成，酒馆数据已替换。', { exact: true }).waitFor()
  assert.equal(await page.getByText('恢复完成，酒馆数据已替换。', { exact: true }).count(), 1)
  assert.equal(await page.getByText('正在替换酒馆数据…', { exact: true }).count(), 0)
  assert.ok(polls >= 2)
})
