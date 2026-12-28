import { sessionScanState } from './session-events.js'

function str(value) {
  return typeof value === 'string' ? value : (value === undefined || value === null ? '' : String(value))
}

function isPlay(chat) {
  return Boolean(chat) && ['story', 'script'].includes(chat.mode || 'story') && chat.requestMode !== 'sillytavern'
}

function assistantTurnOf(row) {
  if (!row || row.role !== 'assistant') return 0
  const turn = Number(row.turn)
  if (Number.isSafeInteger(turn) && turn > 0) return turn
  return row.greeting ? 1 : 0
}

/** The highest story turn carried by any visible assistant floor. */
export function maxVisibleAssistantTurn(chat) {
  let highest = 0
  for (const row of Array.isArray(chat?.messages) ? chat.messages : []) {
    const turn = assistantTurnOf(row)
    if (turn > highest) highest = turn
  }
  return highest
}

function moveKeyedMap(map, moves) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return false
  let changed = false
  for (const move of moves) {
    const oldKey = String(move.fromTurn)
    if (!Object.hasOwn(map, oldKey)) continue
    const newKey = String(move.toTurn)
    if (Object.hasOwn(map, newKey)) continue
    map[newKey] = map[oldKey]
    delete map[oldKey]
    changed = true
  }
  return changed
}

function moveNativeCommits(chat, moves) {
  const commits = chat.nativeCommits
  if (!commits || typeof commits !== 'object' || Array.isArray(commits)) return false
  let changed = false
  for (const move of moves) {
    const oldKey = String(move.fromTurn)
    const entry = commits[oldKey]
    if (!entry || typeof entry !== 'object') continue
    const belongs = Number.isSafeInteger(entry.messageIndex)
      ? entry.messageIndex === move.messageIndex
      : Number(entry.turn) === move.fromTurn
    if (!belongs) continue
    const newKey = String(move.toTurn)
    if (Object.hasOwn(commits, newKey)) continue
    commits[newKey] = { ...entry, turn: move.toTurn }
    delete commits[oldKey]
    changed = true
  }
  return changed
}

/**
 * Make assistant story turns strictly increasing in visible message order.
 * The offending floor receives a fresh turn above everything before it; its
 * paired user rows follow. Plugin per-turn data is intentionally left alone:
 * records written against a bad anchor must not be re-attached to a repaired
 * floor (that could expose a duplicate memory code made from a partial view).
 */
export function repairChatTurnOrder(chat) {
  const messages = Array.isArray(chat?.messages) ? chat.messages : []
  const moves = []
  let changed = false
  let highest = 0
  let previousAssistant = -1
  for (let index = 0; index < messages.length; index++) {
    const row = messages[index]
    if (!row || row.role !== 'assistant') continue
    const before = assistantTurnOf(row)
    if (before > highest) {
      highest = before
      previousAssistant = index
      continue
    }
    const next = highest + 1
    highest = next
    moves.push({
      messageIndex: index,
      fromTurn: before,
      toTurn: next,
      ...(str(row.messageUid) ? { messageUid: str(row.messageUid) } : {})
    })
    if (row.turn !== next) { row.turn = next; changed = true }
    for (let userIndex = previousAssistant + 1; userIndex < index; userIndex++) {
      const user = messages[userIndex]
      if (user?.role === 'user' && user.turn !== next) { user.turn = next; changed = true }
    }
    previousAssistant = index
  }
  if (moves.length) {
    if (moveNativeCommits(chat, moves)) changed = true
    if (moveKeyedMap(chat.regeneratedDshTurns, moves)) changed = true
  }
  return { changed, moves, maxTurn: highest }
}

/** The highest native DSH turn already started or ended in this session. */
export function sessionTurnFloor(events) {
  const scan = sessionScanState(Array.isArray(events) ? events : [])
  return Math.max(Number(scan.lastTurn) || 0, Number(scan.lastTurnEnd) || 0)
}

/**
 * Repairs persisted story turns and keeps the bound foreground session's native
 * counter ahead of them, so a later turn never reuses a story turn that is
 * already visible. When a session cannot be read, callers may supply a
 * rotateSession fallback to move the chat onto a freshly reserved track.
 */
export function createForegroundTurnRepair({
  readChat, updateChat, readNativeEvents, reserveSessionTurns, rotateSession = null,
  isSessionBusy = () => false,
  logger = console
} = {}) {
  async function reserveTurns(sessionId, maxTurn, reason) {
    let events
    try { events = await readNativeEvents(sessionId) } catch { events = null }
    if (!Array.isArray(events)) {
      if (typeof rotateSession === 'function') {
        const result = await rotateSession(sessionId, { purgeOld: false, reason })
        return { rotated: true, rotatedFrom: sessionId, sessionId: str(result?.sessionId), reserved: false, floor: 0 }
      }
      return { rotated: false, reserved: false, floor: 0, unavailable: true }
    }
    const scan = sessionScanState(events)
    const floor = sessionTurnFloor(events)
    if (floor >= maxTurn) return { rotated: false, reserved: false, floor }
    if (scan.openTurn !== null || scan.lastTurnStartIndex > scan.lastTurnEndIndex || scan.compactionOpen) {
      return { rotated: false, reserved: false, floor, busy: true }
    }
    if (typeof reserveSessionTurns !== 'function') return { rotated: false, reserved: false, floor, unavailable: true }
    await reserveSessionTurns(sessionId, maxTurn, { reason })
    return { rotated: false, reserved: true, floor: maxTurn, before: floor }
  }

  async function repairChat(chat, { reason = 'repair', allowSessionRepair = true } = {}) {
    if (!chat || !isPlay(chat) || typeof updateChat !== 'function') return { changed: false, moves: [], maxTurn: 0 }
    if (allowSessionRepair && isSessionBusy(str(chat.sessionId))) {
      return { changed: false, moves: [], maxTurn: maxVisibleAssistantTurn(chat), skippedBusy: true }
    }
    let changed = false
    let moves = []
    await updateChat(chat.id, current => {
      const report = repairChatTurnOrder(current)
      changed = report.changed
      moves = report.moves
      return report.changed ? current : undefined
    }, { source: 'foreground.turn-repair', touchUpdatedAt: false })
    const latest = changed || moves.length ? (await readChat(chat.id)) || chat : chat
    const maxTurn = maxVisibleAssistantTurn(latest)
    let session = { rotated: false, reserved: false, floor: 0 }
    if (allowSessionRepair && maxTurn > 0 && str(latest.sessionId)) {
      session = await reserveTurns(str(latest.sessionId), maxTurn, reason)
    }
    return { changed, moves, maxTurn, session }
  }

  async function repairChatById(chatId, options) {
    const chat = typeof readChat === 'function' ? await readChat(chatId) : undefined
    if (!chat) return null
    return await repairChat(chat, options)
  }

  async function recoverAll(chats) {
    for (const row of Array.isArray(chats) ? chats : []) {
      const chatId = typeof row === 'string' ? row : row?.id
      if (!chatId) continue
      try { await repairChatById(chatId, { reason: 'startup' }) }
      catch (error) { logger.warn?.('dsh-tavern: 启动修复会话轮次失败', chatId, str(error?.message || error)) }
    }
  }

  async function assertTurnAlignment({ sessionId, turn, chat } = {}) {
    const current = chat && Array.isArray(chat.messages) ? chat : await readChat?.(str(sessionId))
    if (!current || !isPlay(current)) return
    const nativeTurn = Math.max(0, Number(turn) || 0)
    const maxTurn = maxVisibleAssistantTurn(current)
    if (nativeTurn > maxTurn) return
    // The current native turn is already open, so only persisted chat turns can
    // be normalized here; the session counter is repaired by startup/next retry.
    try { await repairChat(current, { reason: 'guard', allowSessionRepair: false }) }
    catch (error) { logger.warn?.('dsh-tavern: 修复错位轮次失败', str(current.id), str(error?.message || error)) }
    const error = new Error('会话轮次错位，本轮已取消；请重新发送，让宿主先修复会话轮次。')
    error.code = 'TAVERN_TURN_OUT_OF_ORDER'
    error.details = { sessionId: str(sessionId), chatId: str(current.id), turn: nativeTurn, maxTurn }
    logger.warn?.('dsh-tavern: 阻止会话轮次回退', JSON.stringify(error.details))
    throw error
  }

  return { repairChat, repairChatById, recoverAll, assertTurnAlignment, reserveTurns }
}
