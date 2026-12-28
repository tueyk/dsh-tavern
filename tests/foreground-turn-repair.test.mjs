import assert from 'node:assert/strict'
import test from 'node:test'

import {
  createForegroundTurnRepair,
  maxVisibleAssistantTurn,
  repairChatTurnOrder,
  sessionTurnFloor
} from '../tavern-plugin/lib/domain/foreground-turn-repair.js'

function message(index, role, turn, extra = {}) {
  return {
    role, turn,
    ...(role === 'assistant' ? { messageUid: 'uid-' + index, text: '正文' + index } : { text: '输入' + index }),
    ...extra
  }
}

test('repairChatTurnOrder 把尾部错位的新回复挪到最大可见轮次之后，并带上同轮玩家行', () => {
  const chat = {
    mode: 'story',
    messages: [
      message(0, 'assistant', 1, { greeting: true }),
      message(1, 'user', 3), message(2, 'assistant', 3),
      message(3, 'user', 4), message(4, 'assistant', 4),
      message(5, 'user', 7), message(6, 'assistant', 7),
      message(7, 'user', 2), message(8, 'assistant', 2)
    ],
    nativeCommits: { 2: { turn: 2, messageIndex: 8, requestId: 'req-new' } },
    regeneratedDshTurns: { 2: 2 }
  }
  const report = repairChatTurnOrder(chat)
  assert.equal(report.changed, true)
  assert.deepEqual(report.moves, [{ messageIndex: 8, fromTurn: 2, toTurn: 8, messageUid: 'uid-8' }])
  assert.equal(report.maxTurn, 8)
  assert.equal(chat.messages[8].turn, 8)
  assert.equal(chat.messages[7].turn, 8)
  assert.deepEqual(chat.messages.slice(0, 7).map(row => row.turn), [1, 3, 3, 4, 4, 7, 7])
  assert.equal(chat.nativeCommits['2'], undefined)
  assert.equal(chat.nativeCommits['8'].turn, 8)
  assert.equal(chat.nativeCommits['8'].requestId, 'req-new')
  assert.equal(chat.regeneratedDshTurns['2'], undefined)
  assert.equal(chat.regeneratedDshTurns['8'], 2)
})

test('repairChatTurnOrder 处理重复轮次且正常顺序不变', () => {
  const chat = { mode: 'story', messages: [
    message(0, 'assistant', 1), message(1, 'user', 2), message(2, 'assistant', 2),
    message(3, 'user', 2), message(4, 'assistant', 2)
  ] }
  const report = repairChatTurnOrder(chat)
  assert.deepEqual(report.moves, [{ messageIndex: 4, fromTurn: 2, toTurn: 3, messageUid: 'uid-4' }])
  assert.deepEqual(chat.messages.map(row => row.turn), [1, 2, 2, 3, 3])

  const normal = { mode: 'story', messages: [message(0, 'assistant', 1), message(1, 'user', 2), message(2, 'assistant', 2)] }
  const unchanged = repairChatTurnOrder(normal)
  assert.equal(unchanged.changed, false)
  assert.deepEqual(unchanged.moves, [])
})

test('maxVisibleAssistantTurn 取所有可见助手楼层的最大轮次而不是尾部', () => {
  const chat = { messages: [message(0, 'assistant', 1), message(1, 'assistant', 7), message(2, 'assistant', 2)] }
  assert.equal(maxVisibleAssistantTurn(chat), 7)
  assert.equal(maxVisibleAssistantTurn({ messages: [] }), 0)
})

test('sessionTurnFloor 取已开始或结束的最大原生轮号', () => {
  assert.equal(sessionTurnFloor([]), 0)
  assert.equal(sessionTurnFloor([
    { type: 'turn/start', data: { turn: 1 } }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }
  ]), 1)
})

test('repairChat 先归一化聊天轮次，再把绑定的原生会话预留到最大可见轮次', async () => {
  let stored = {
    id: 'chat-1', mode: 'story', requestMode: 'dsh', sessionId: 'session-old',
    messages: [message(0, 'assistant', 1), message(1, 'assistant', 4), message(2, 'assistant', 2)]
  }
  const reserved = []
  const repair = createForegroundTurnRepair({
    readChat: async () => structuredClone(stored),
    updateChat: async (_id, mutate) => {
      const changed = mutate(stored)
      if (changed) stored = changed
      return changed
    },
    readNativeEvents: async () => [
      { type: 'turn/start', data: { turn: 1 } }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }
    ],
    reserveSessionTurns: async (sessionId, maxTurn, info) => { reserved.push({ sessionId, maxTurn, info }) },
    logger: { warn() {} }
  })
  const result = await repair.repairChat(stored, { reason: 'startup' })
  assert.equal(result.changed, true)
  assert.equal(stored.messages[2].turn, 5)
  assert.equal(result.maxTurn, 5)
  assert.deepEqual(result.session, { rotated: false, reserved: true, floor: 5, before: 1 })
  assert.deepEqual(reserved, [{ sessionId: 'session-old', maxTurn: 5, info: { reason: 'startup' } }])
})

test('repairChat 在原生会话不可读取时走换轨回退', async () => {
  const rotated = []
  const repair = createForegroundTurnRepair({
    readChat: async () => ({ id: 'chat-1', mode: 'story', requestMode: 'dsh', sessionId: 'session-gone',
      messages: [message(0, 'assistant', 1), message(1, 'assistant', 3), message(2, 'assistant', 2)] }),
    updateChat: async (_id, mutate) => mutate({ id: 'chat-1', mode: 'story', requestMode: 'dsh', sessionId: 'session-gone',
      messages: [message(0, 'assistant', 1), message(1, 'assistant', 3), message(2, 'assistant', 2)] }),
    readNativeEvents: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }) },
    reserveSessionTurns: async () => { throw new Error('should not reserve missing session') },
    rotateSession: async (sessionId, options) => { rotated.push({ sessionId, options }); return { sessionId: 'session-new' } },
    logger: { warn() {} }
  })
  const result = await repair.repairChatById('chat-1', { reason: 'startup' })
  assert.equal(result.session.rotated, true)
  assert.equal(result.session.sessionId, 'session-new')
  assert.deepEqual(rotated, [{ sessionId: 'session-gone', options: { purgeOld: false, reason: 'startup' } }])
})

test('assertTurnAlignment 阻止原生轮号不大于可见最大轮次的生成', async () => {
  const chat = { id: 'chat-1', mode: 'story', requestMode: 'dsh', sessionId: 'session-old',
    messages: [message(0, 'assistant', 1), message(1, 'assistant', 7)] }
  const repair = createForegroundTurnRepair({
    readChat: async () => structuredClone(chat),
    updateChat: async () => undefined,
    readNativeEvents: async () => [],
    reserveSessionTurns: async () => { throw new Error('guard 阶段不应在打开的回合里预留轮次') },
    logger: { warn() {} }
  })
  await assert.rejects(() => repair.assertTurnAlignment({ sessionId: 'session-old', turn: 2, chat }),
    error => error.code === 'TAVERN_TURN_OUT_OF_ORDER' && error.details.turn === 2 && error.details.maxTurn === 7)
  await repair.assertTurnAlignment({ sessionId: 'session-old', turn: 8, chat })
})
