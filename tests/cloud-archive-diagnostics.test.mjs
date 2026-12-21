import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { collectCloudArchiveDiagnostics, redactSyncText } from '../tavern-plugin/lib/domain/cloud-archive-diagnostics.js'

async function tempDir() {
  return await mkdtemp(path.join(os.tmpdir(), 'dsht-sync-diagnostics-'))
}

test('PC 同步日志进入导出内容并遮蔽服务器、用户名、应用目录与令牌', async () => {
  const root = await tempDir()
  try {
    const stateDir = path.join(root, 'state')
    const logsDir = path.join(stateDir, 'logs')
    await mkdir(logsDir, { recursive: true })
    await writeFile(path.join(stateDir, 'secret.json'), JSON.stringify({ token: 'TOP-SECRET-TOKEN-123' }))
    await writeFile(path.join(logsDir, 'jobs.jsonl'),
      JSON.stringify({ version: 1, jobId: 'job-1', op: 'restore', status: 'failed', error: { code: 'INTERNAL_ERROR', message: 'ENOENT C:\\Users\\alice\\AppData\\Local\\dsh-tavern' } }) + '\n')
    await writeFile(path.join(logsDir, 'cloud-archive.log'), [
      '2026-12-21T13:42:40.000Z 开始任务 job-1（restore）',
      '2026-12-21T13:42:41.000Z 请求 https://123.206.103.117:9448/cloud-save/v1/vault 失败',
      '2026-12-21T13:42:42.000Z 裸地址 10.1.2.3:9448 与本机 127.0.0.1:3080',
      '2026-12-21T13:42:43.000Z path=C:\\Users\\alice\\AppData\\Local\\dsh-tavern\\cloud-archive\\logs\\x.log',
      '2026-12-21T13:42:44.000Z android=/data/user/0/io.github.flizzywine.dshtavern.bionic/files/sync/logs/a.log',
      '2026-12-21T13:42:45.000Z Authorization: Bearer abcdefghijklmnop api_key=supersecretvalue123 sk-abcdefghijklmnop',
    ].join('\n') + '\n')
    await writeFile(path.join(logsDir, 'cloud-archive.log.1'), '2026-12-21T13:00:00.000Z 旧日志 old-marker\n')

    const result = await collectCloudArchiveDiagnostics({
      env: { DSH_TAVERN_CLOUD_ARCHIVE_DIR: stateDir },
      platform: 'win32',
    })
    const byPath = new Map(result.entries.map(entry => [entry.path, entry.content]))
    assert.ok(byPath.get('sync/pc/jobs.jsonl'))
    const log = byPath.get('sync/pc/cloud-archive.log')
    assert.ok(log)
    assert.match(byPath.get('sync/pc/cloud-archive.log.1'), /old-marker/)
    assert.match(byPath.get('sync/README.txt'), /不包含访问令牌、服务器地址/)
    for (const content of byPath.values()) {
      assert.equal(content.includes('TOP-SECRET-TOKEN-123'), false, '不得读取 secret.json')
      assert.equal(content.includes('123.206.103.117'), false, '服务器地址应被遮蔽')
      assert.equal(content.includes('10.1.2.3'), false, '裸地址应被遮蔽')
      assert.equal(content.includes('alice'), false, '电脑用户名应被遮蔽')
      assert.equal(content.includes('io.github.flizzywine.dshtavern.bionic'), false, '安卓应用目录应被遮蔽')
    }
    assert.match(log, /\[服务器\]/)
    assert.match(log, /\[地址\]/)
    assert.match(log, /\[用户\]/)
    assert.match(log, /\[应用\]/)
    assert.match(log, /\[REDACTED\]/)
    assert.equal(log.includes('127.0.0.1:3080'), true, '本机地址应保留以便排查')
    assert.ok(result.notes.some(note => note.includes('sync/')))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('安卓同步日志按目录环境变量收集，跳过空日志', async () => {
  const root = await tempDir()
  try {
    const logsDir = path.join(root, 'android-logs')
    await mkdir(logsDir, { recursive: true })
    await writeFile(path.join(logsDir, 'jobs.jsonl'), JSON.stringify({ version: 1, jobId: 'job-a', op: 'upload', ok: false, error: { code: 'INTERNAL_ERROR', message: 'boom' } }) + '\n')
    await writeFile(path.join(logsDir, '20261221-134000-upload.log'), 'failed /data/user/0/io.github.flizzywine.dshtavern.bionic/files/sync/logs/x\n')
    await writeFile(path.join(logsDir, '20261221-134100-restore.log'), 'restore-stderr-marker\n')
    await writeFile(path.join(logsDir, '20261221-134200-list.log'), '')
    await writeFile(path.join(logsDir, 'ignored.txt'), 'not a log')

    const result = await collectCloudArchiveDiagnostics({
      env: { DSH_TAVERN_SYNC_LOG_DIR: logsDir },
      platform: 'android',
    })
    const paths = result.entries.map(entry => entry.path)
    assert.ok(paths.includes('sync/android/jobs.jsonl'))
    assert.ok(paths.includes('sync/android/20261221-134000-upload.log'))
    assert.ok(paths.includes('sync/android/20261221-134100-restore.log'))
    assert.equal(paths.includes('sync/android/20261221-134200-list.log'), false, '空日志不进入导出包')
    assert.equal(paths.includes('sync/android/ignored.txt'), false)
    const uploadLog = result.entries.find(entry => entry.path.endsWith('upload.log')).content
    assert.equal(uploadLog.includes('io.github.flizzywine.dshtavern.bionic'), false)
    assert.match(uploadLog, /\[应用\]/)

    const missing = await collectCloudArchiveDiagnostics({ env: {}, platform: 'android' })
    assert.equal(missing.entries.some(entry => entry.path.startsWith('sync/android/')), false)
    assert.match(missing.entries.find(entry => entry.path === 'sync/README.txt').content, /暂无可导出的云端存档同步记录/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('同步日志超过预算时只保留末尾并限制合计大小', async () => {
  const root = await tempDir()
  try {
    const stateDir = path.join(root, 'state')
    const logsDir = path.join(stateDir, 'logs')
    await mkdir(logsDir, { recursive: true })
    const big = 'A'.repeat(600 * 1024)
    await writeFile(path.join(logsDir, 'cloud-archive.log'), 'head\n' + big + '\nTAIL-CURRENT\n')
    await writeFile(path.join(logsDir, 'cloud-archive.log.1'), 'head-old\n' + big + '\nTAIL-OLD\n')

    const result = await collectCloudArchiveDiagnostics({
      env: { DSH_TAVERN_CLOUD_ARCHIVE_DIR: stateDir },
      platform: 'win32',
    })
    const logs = result.entries.filter(entry => entry.path !== 'sync/README.txt')
    const total = logs.reduce((sum, entry) => sum + Buffer.byteLength(entry.content), 0)
    assert.ok(total <= 1024 * 1024, '同步部分不应超过约 1 MB')
    const current = result.entries.find(entry => entry.path === 'sync/pc/cloud-archive.log')
    assert.match(current.content, /TAIL-CURRENT\n$/)
    assert.equal(current.content.includes(big), false)
    const readme = result.entries.find(entry => entry.path === 'sync/README.txt').content
    assert.match(readme, /只保留末尾/)
    assert.match(readme, /sync\/pc\/cloud-archive\.log（只保留末尾）/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('redactSyncText 不修改已遮蔽的占位符和普通文本', () => {
  const text = redactSyncText('job restore failed at C:\\Users\\bob\\x.log via https://example.test:9448/cloud-save 127.0.0.1:3080')
  assert.match(text, /job restore failed at C:\\Users\\\[用户\]\\x\.log/)
  assert.match(text, /https:\/\/\[服务器\]\/cloud-save/)
  assert.match(text, /127\.0\.0\.1:3080/)
  assert.equal(text.includes('bob'), false)
  assert.equal(text.includes('example.test'), false)
})
