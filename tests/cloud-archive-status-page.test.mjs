import assert from 'node:assert/strict'
import vm from 'node:vm'
import test from 'node:test'
import {
  acceptsHtmlNavigation, formatWaitingBytes, WAITING_PAGE_HTML, waitingProgress,
} from '../bin/cloud-archive-status-page.mjs'

function inlineScript(html) {
  const match = html.match(/<script>([\s\S]*?)<\/script>/)
  assert.ok(match, 'waiting page should contain an inline script')
  return match[1]
}

function makeDom() {
  const elements = {}
  for (const id of ['message', 'detail', 'progress', 'bar', 'fill', 'label', 'meter-detail']) {
    elements[id] = { textContent: '', hidden: false, style: {}, setAttribute() {}, removeAttribute() {}, classList: { add() {}, remove() {} } }
  }
  const classes = new Set()
  const attributes = {}
  elements.bar.classList = { add: name => classes.add(name), remove: name => classes.delete(name) }
  elements.bar.setAttribute = (name, value) => { attributes[name] = String(value) }
  elements.bar.removeAttribute = name => { delete attributes[name] }
  return { elements, classes, attributes }
}

async function runPage(responses) {
  const dom = makeDom()
  let reloads = 0
  let timerCalls = 0
  const queue = [...responses]
  const sandbox = {
    document: { getElementById: id => dom.elements[id] || null },
    window: {
      setTimeout: fn => {
        timerCalls += 1
        if (timerCalls > 100) throw new Error('waiting page polling did not settle')
        Promise.resolve().then(fn)
        return timerCalls
      },
      location: { reload: () => { reloads += 1 } },
    },
    fetch: async () => {
      const response = queue.shift()
      if (!response) throw new Error('unexpected fetch')
      return response
    },
  }
  vm.runInNewContext(inlineScript(WAITING_PAGE_HTML), sandbox)
  await new Promise(resolve => setImmediate(resolve))
  return { dom, reloads, remaining: queue.length }
}

const json = (body, status = 200) => ({ status, ok: status >= 200 && status < 300, json: async () => body })

test('waiting page is only for browser HTML navigations', () => {
  assert.equal(acceptsHtmlNavigation({ method: 'GET', headers: { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' } }), true)
  assert.equal(acceptsHtmlNavigation({ method: 'HEAD', headers: { accept: 'TEXT/HTML' } }), true)
  assert.equal(acceptsHtmlNavigation({ method: 'POST', headers: { accept: 'text/html' } }), false)
  assert.equal(acceptsHtmlNavigation({ method: 'GET', headers: { accept: '*/*' } }), false)
  assert.equal(acceptsHtmlNavigation({ method: 'GET', headers: {} }), false)
  assert.equal(acceptsHtmlNavigation(null), false)
})

test('waiting progress mirrors the Android phases and percentages', () => {
  assert.equal(formatWaitingBytes(2048), '2.0 KB')
  assert.equal(formatWaitingBytes(512), '512 B')
  assert.deepEqual(waitingProgress({ op: 'upload', phase: 'scan', progress: { phase: 'scan', done: 0, total: 1 } }),
    { label: '读取酒馆数据', detail: '0 / 1', percent: 0, indeterminate: false })
  assert.deepEqual(waitingProgress({ op: 'upload', phase: 'upload', progress: { phase: 'upload', done: 3, total: 10, uploadedBytes: 2048 } }),
    { label: '上传存档', detail: '3 / 10 · 2.0 KB', percent: 30, indeterminate: false })
  assert.deepEqual(waitingProgress({ op: 'upload', phase: 'manifest', progress: { phase: 'manifest', done: 0, total: 1 } }),
    { label: '保存存档', detail: '0 / 1', percent: 0, indeterminate: false })
  assert.deepEqual(waitingProgress({ op: 'restore', phase: 'local-backup', progress: { phase: 'local-backup', done: 0, total: 1 } }),
    { label: '备份当前数据', detail: '0 / 1', percent: 0, indeterminate: false })
  assert.deepEqual(waitingProgress({ op: 'restore', phase: 'encrypt', progress: { phase: 'encrypt', done: 7, total: null } }),
    { label: '备份当前数据', detail: '', percent: 0, indeterminate: true })
  assert.deepEqual(waitingProgress({ op: 'restore', phase: 'staging', progress: { phase: 'staging', done: 12, total: 20, bytes: 2048 } }),
    { label: '下载并准备恢复数据', detail: '12 / 20 块 · 2.0 KB', percent: 60, indeterminate: false })
  assert.deepEqual(waitingProgress({ op: 'restore', phase: 'staged', progress: { phase: 'staged', files: 12 } }),
    { label: '准备恢复数据', detail: '已处理 12 个文件', percent: 0, indeterminate: true })
  const apply = waitingProgress({ op: 'restore', phase: 'apply', progress: { phase: 'apply', done: 0, total: 1 } })
  assert.equal(apply.label, '恢复酒馆数据')
  assert.equal(apply.percent, 100)
  assert.equal(apply.indeterminate, false)
  assert.match(apply.detail, /正在替换酒馆数据/)
  assert.deepEqual(waitingProgress({ op: 'upload', pendingConfirm: { message: '将淘汰最旧的一份' } }),
    { label: '等待确认', detail: '将淘汰最旧的一份', percent: 100, indeterminate: false })
  assert.equal(waitingProgress({ op: 'restore', phase: 'stopping' }).label, '正在停止酒馆…')
  assert.equal(waitingProgress({ op: 'restore', phase: 'starting' }).label, '正在重新启动酒馆…')
})

test('waiting page stays self-contained and includes the progress bar', () => {
  assert.match(WAITING_PAGE_HTML, /正在处理云端存档，请稍候，完成后会自动回到酒馆/)
  assert.match(WAITING_PAGE_HTML, /\/api\/dsh-tavern\/cloudArchiveJob/)
  assert.match(WAITING_PAGE_HTML, /role="progressbar"/)
  assert.match(WAITING_PAGE_HTML, /id="meter-detail"/)
  assert.match(WAITING_PAGE_HTML, /is-indeterminate/)
  assert.doesNotMatch(WAITING_PAGE_HTML, /<script[^>]+\bsrc=|<link[^>]+\bhref=/i)
})

test('waiting page script renders progress and stops on restart failure', async () => {
  const result = await runPage([
    json({ ok: true, runtimeGeneration: 'cloud-archive-job-1', job: { op: 'upload', phase: 'upload', progress: { phase: 'upload', done: 3, total: 10, uploadedBytes: 2048 } } }),
    json({ ok: true, runtimeGeneration: 'cloud-archive-job-1', job: { op: 'upload', phase: 'restart-failed', restartError: 'boom' } }),
  ])
  assert.equal(result.dom.elements.label.textContent, '上传存档')
  assert.equal(result.dom.elements['meter-detail'].textContent, '3 / 10 · 2.0 KB')
  assert.equal(result.dom.elements.fill.style.width, '30%')
  assert.equal(result.dom.attributes['aria-valuenow'], '30')
  assert.equal(result.dom.elements.message.textContent, '酒馆未能自动重新启动。')
  assert.equal(result.dom.elements.detail.textContent, 'boom')
  assert.equal(result.dom.elements.progress.hidden, true)
  assert.equal(result.reloads, 0)
})

test('waiting page script reloads once the real tavern answers', async () => {
  const result = await runPage([
    json({ ok: true, runtimeGeneration: 'cloud-archive-job-1', job: { op: 'restore', phase: 'local-backup', progress: { phase: 'local-backup', done: 0, total: 1 } } }),
    json({ ok: true, runtimeGeneration: 'runtime-123', job: { op: 'restore', phase: 'done', status: 'succeeded' } }),
  ])
  assert.equal(result.dom.elements.label.textContent, '备份当前数据')
  assert.equal(result.reloads, 1)
})
