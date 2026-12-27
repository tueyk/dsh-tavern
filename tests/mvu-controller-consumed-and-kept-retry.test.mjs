import assert from 'node:assert/strict'
import test from 'node:test'

import { createMvuSettlementModule } from '../tavern-plugin/lib/domain/mvu-background-settlement.js'
import { validateMvuLimits } from '../tavern-plugin/lib/domain/mvu-limits.js'

function pointerParts(pointer) {
  return String(pointer).split('/').slice(1).map(part => part.replaceAll('~1', '/').replaceAll('~0', '~'))
}

function applyPatch(start, command) {
  const operations = JSON.parse(String(command).match(/<JSONPatch>([\s\S]*?)<\/JSONPatch>/)[1])
  const after = structuredClone(start)
  for (const operation of operations) {
    const parts = pointerParts(operation.path)
    let parent = after.stat_data
    for (const key of parts.slice(0, -1)) {
      parent = parent && typeof parent === 'object' ? parent[key] : null
    }
    if (!parent || typeof parent !== 'object') continue
    const key = parts.at(-1)
    if (operation.op === 'replace' || operation.op === 'add' || operation.op === 'insert') parent[key] = structuredClone(operation.value)
    else if (operation.op === 'remove') delete parent[key]
    else if (operation.op === 'delta') parent[key] = Number((parent[key] + operation.value).toPrecision(12))
  }
  return after
}

function runtimeFor(onCall = () => 'ok') {
  let calls = 0
  return {
    get calls() { return calls },
    async settleMvuUpdate(request) {
      calls++
      if (onCall(calls) === 'runtime-error') {
        return {
          updated: false, rejected: true, failureStage: 'runtime', retryable: true,
          validation: { changes: [], sideEffects: [], failures: [{ message: '模型输出达到 token 上限' }] },
          diagnostics: []
        }
      }
      const after = applyPatch(request.baselineVariables, request.command)
      const validation = await request.validate({ before: request.baselineVariables, after })
      if (validation.failures.length) {
        return {
          updated: false, rejected: true, failureStage: 'validation', retryable: true, validation,
          variables: structuredClone(request.baselineVariables), diagnostics: []
        }
      }
      return { updated: true, validation, variables: after, diagnostics: [], effect: { changes: [] } }
    }
  }
}

function timeController() {
  return {
    owner: 'time', name: 'yiseriya-time',
    classification: {
      '/世界/日期': { llm: false, code: true },
      '/世界/时间': { llm: false, code: true },
      '/世界/本轮经过分钟': { llm: true, code: true },
      '/世界/时间设定': { llm: true, code: true }
    },
    tick({ baseline, state }) {
      const world = state.世界 || {}
      const base = baseline.世界 || {}
      const operations = []
      const elapsed = Number(world.本轮经过分钟) || 0
      if (elapsed !== 0) {
        const [hour, minute] = String(base.时间 || '00:00').split(':').map(Number)
        const total = ((hour * 60 + minute + elapsed) % 1440 + 1440) % 1440
        const next = String(Math.floor(total / 60)).padStart(2, '0') + ':' + String(total % 60).padStart(2, '0')
        if (next !== base.时间) operations.push({ op: 'replace', path: '/世界/时间', value: next })
      }
      if (world.本轮经过分钟 !== 0) operations.push({ op: 'replace', path: '/世界/本轮经过分钟', value: 0 })
      return { operations }
    }
  }
}

const initialVariables = () => ({
  stat_data: {
    世界: { 日期: '圣光历1497年1月1日', 时间: '09:00', 本轮经过分钟: 0, 时间设定: '' },
    主要NPC: {},
    金币: 10,
    $meta: { limits: { 金币: { min: 0, integer: true } } }
  }
})

test('controller-consumed co-managed input advances the clock and resets without no-effect rejection', async () => {
  const currentVariables = initialVariables()
  const controller = timeController()
  const runtime = runtimeFor()
  const replies = []
  const module = createMvuSettlementModule({
    runtime,
    model: { async run({ onToolCall }) {
      replies.push(JSON.parse(await onToolCall({
        name: 'mvu_submit_update',
        arguments: { operations: [
          { op: 'replace', path: '/stat_data/世界/本轮经过分钟', valueJson: '5' },
          { op: 'insert', path: '/stat_data/主要NPC/米拉', valueJson: JSON.stringify({ 姓名: '米拉', 好感: 0 }) }
        ] }
      })))
      return { text: '' }
    } }
  })
  const result = await module.settleVariables({
    operationId: 'controller-consumed', chatId: 'c', branchId: 'b', basedOnRevision: 1, sessionId: 's',
    messageId: 0, swipeId: 0, storyText: '正文。', currentVariables,
    variableLimits: validateMvuLimits(currentVariables.stat_data).normalized,
    variableClassification: controller.classification, mvuControllers: [controller],
    backgroundTasks: { posture: false }
  })
  assert.equal(replies[0].ok, true)
  assert.equal(result.receipt.status, 'updated')
  assert.equal(runtime.calls, 1)
  assert.equal(result.variables.stat_data.世界.时间, '09:05')
  assert.equal(result.variables.stat_data.世界.本轮经过分钟, 0)
  assert.deepEqual(result.variables.stat_data.主要NPC.米拉, { 姓名: '米拉', 好感: 0 })
  assert.deepEqual(result.receipt.failures, [])
})

test('a runtime failure while saving kept operations retains a pending submission for redelivery', async () => {
  const currentVariables = initialVariables()
  const controller = timeController()
  const runtime = runtimeFor(calls => calls === 2 ? 'runtime-error' : 'ok')
  const replies = []
  const module = createMvuSettlementModule({
    runtime,
    model: { async run({ onToolCall }) {
      replies.push(JSON.parse(await onToolCall({
        name: 'mvu_submit_update',
        arguments: { operations: [
          { op: 'insert', path: '/stat_data/主要NPC/米拉', valueJson: JSON.stringify({ 姓名: '米拉', 好感: 0 }) },
          { op: 'replace', path: '/stat_data/金币', valueJson: '5.5' }
        ] }
      })))
      replies.push(JSON.parse(await onToolCall({ name: 'mvu_submit_update', arguments: { operations: [] } })))
      return { text: '' }
    } }
  })
  const input = {
    operationId: 'kept-runtime-failure', chatId: 'c', branchId: 'b', basedOnRevision: 1, sessionId: 's',
    messageId: 0, swipeId: 0, storyText: '正文。', currentVariables,
    variableLimits: validateMvuLimits(currentVariables.stat_data).normalized,
    variableClassification: controller.classification, mvuControllers: [controller],
    backgroundTasks: { posture: false }
  }
  const result = await module.settleVariables(input)
  assert.equal(replies[0].ok, false)
  assert.equal(replies[0].segmented, true)
  assert.deepEqual(replies[0].kept, ['/stat_data/主要NPC/米拉'])
  assert.deepEqual(replies[0].rejected.map(row => row.path), ['/stat_data/金币'])
  assert.equal(replies[1].deferred, true)
  assert.equal(replies[1].deferredReason, 'runtime-retry')
  assert.equal(result.receipt.status, 'pending')
  assert.match(result.receipt.summary, /保留的变量操作暂未保存/)
  assert.match(result.receipt.summary, /重试变量结算/)
  assert.deepEqual(result.submission.operations.map(operation => operation.path), ['/stat_data/主要NPC/米拉'])
  assert.equal(runtime.calls, 2)

  const redelivered = await module.resumeVariables({ ...input, submission: result.submission })
  assert.equal(runtime.calls, 3)
  assert.equal(redelivered.receipt.status, 'updated')
  assert.deepEqual(redelivered.variables.stat_data.主要NPC.米拉, { 姓名: '米拉', 好感: 0 })
  assert.equal(redelivered.variables.stat_data.金币, 10)
})
