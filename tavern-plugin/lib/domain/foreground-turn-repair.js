import { sessionScanState } from './session-events.js'

function str(value) {
  return typeof value === 'string' ? value : (value === undefined || value === null ? '' : String(value))
}

function isPlay(chat) {
  return Boolean(chat) && ['story', 'script'].includes(chat.mode || 'story') && chat.requestMode !== 'sillytavern'
}

function assistantTurnOf(row) {
  if (!row || row.role !== 'assistant' || row.placeholder === true) return 0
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

/** The max after the same normalization repairChatTurnOrder applies, without writing. */
export function normalizedMaxAssistantTurn(chat) {
  let highest = 0
  for (const row of Array.isArray(chat?.messages) ? chat.messages : []) {
    if (!row || row.role !== 'assistant' || row.placeholder === true) continue
    const before = assistantTurnOf(row)
    highest = before > highest ? before : highest + 1
  }
  return highest
}

/** Whether any committed assistant floor would need a fresh turn number. */
export function chatTurnOrderNeedsRepair(chat) {
  let highest = 0
  for (const row of Array.isArray(chat?.messages) ? chat.messages : []) {
    if (!row || row.role !== 'assistant' || row.placeholder === true) continue
    const before = assistantTurnOf(row)
    if (before <= highest) return true
    highest = before
  }
  return false
}

function moveKeyedMap(map, moves) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return false
  const staged = []
  for (const move of moves) {
    const oldKey = String(move.fromTurn)
    if (!Object.hasOwn(map, oldKey)) continue
    const newKey = String(move.toTurn)
    staged.push({ oldKey, newKey, value: map[oldKey] })
  }
  if (staged.length === 0) return false
  for (const move of staged) delete map[move.oldKey]
  for (const move of staged) {
    if (Object.hasOwn(map, move.newKey)) continue
    map[move.newKey] = move.value
  }
  return true
}

function moveNativeCommits(chat, moves, ambiguousTurns) {
  const commits = chat.nativeCommits
  if (!commits || typeof commits !== 'object' || Array.isArray(commits)) return false
  const staged = []
  for (const move of moves) {
    const oldKey = String(move.fromTurn)
    const entry = commits[oldKey]
    if (!entry || typeof entry !== 'object') continue
    const belongs = Number.isSafeInteger(entry.messageIndex)
      ? entry.messageIndex === move.messageIndex
      : !ambiguousTurns.has(move.fromTurn) && Number(entry.turn) === move.fromTurn
    if (!belongs) continue
    staged.push({ oldKey, newKey: String(move.toTurn), turn: move.toTurn, entry })
  }
  if (staged.length === 0) return false
  for (const move of staged) delete commits[move.oldKey]
  for (const move of staged) {
    if (Object.hasOwn(commits, move.newKey)) continue
    commits[move.newKey] = { ...move.entry, turn: move.turn }
  }
  return true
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
  const sourceTurnCounts = new Map()
  for (const row of messages) {
    if (!row || row.role !== 'assistant' || row.placeholder === true) continue
    const turn = assistantTurnOf(row)
    sourceTurnCounts.set(turn, (sourceTurnCounts.get(turn) || 0) + 1)
  }
  for (let index = 0; index < messages.length; index++) {
    const row = messages[index]
    if (!row || row.role !== 'assistant' || row.placeholder === true) continue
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
      if (user?.role === 'user' && user.placeholder !== true && user.turn !== next) { user.turn = next; changed = true }
    }
    previousAssistant = index
  }
  if (moves.length) {
    const ambiguousTurns = new Set(moves.map(move => move.fromTurn).filter(turn => (sourceTurnCounts.get(turn) || 0) > 1))
    if (moveNativeCommits(chat, moves, ambiguousTurns)) changed = true
    const uniqueMoves = moves.filter(move => (sourceTurnCounts.get(move.fromTurn) || 0) === 1)
    if (moveKeyedMap(chat.regeneratedDshTurns, uniqueMoves)) changed = true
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
  requestSessionRepair = null,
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
    const outcome = await reserveSessionTurns(sessionId, maxTurn, { reason })
    if (outcome === false) return { rotated: false, reserved: false, floor, busy: true }
    return { rotated: false, reserved: true, floor: maxTurn, before: floor }
  }

  async function repairChat(chat, { reason = 'repair', allowSessionRepair = true, deferIfBusy = true } = {}) {
    if (!chat || !isPlay(chat) || typeof updateChat !== 'function') return { changed: false, moves: [], maxTurn: 0 }
    if (allowSessionRepair && isSessionBusy(str(chat.sessionId))) {
      if (deferIfBusy) {
        try { requestSessionRepair?.(str(chat.sessionId), str(chat.id)) }
        catch (error) { logger.warn?.('dsh-tavern: 安排延后轮次修复失败', str(chat.id), str(error?.message || error)) }
      }
      return { changed: false, moves: [], maxTurn: maxVisibleAssistantTurn(chat), skippedBusy: true }
    }
    let changed = false
    let moves = []
    let latest = chat
    if (chatTurnOrderNeedsRepair(chat)) {
      await updateChat(chat.id, current => {
        const report = repairChatTurnOrder(current)
        changed = report.changed
        moves = report.moves
        return report.changed ? current : undefined
      }, { source: 'foreground.turn-repair', touchUpdatedAt: false })
      if (changed || moves.length) latest = (await readChat(chat.id)) || chat
    }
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
    let maxTurn = normalizedMaxAssistantTurn(current)
    if (chatTurnOrderNeedsRepair(current)) {
      // Normalize committed floors even when nativeTurn already clears the old
      // max: bumping an out-of-order tail can raise the effective max to or
      // past the turn that is about to open.
      const report = await repairChat(current, { reason: 'guard', allowSessionRepair: false })
      maxTurn = Math.max(maxTurn, Number(report?.maxTurn) || 0)
    }
    if (nativeTurn > maxTurn) return
    // The current native turn is already open, so only persisted chat turns can
    // be normalized here; the owning runtime reserves boundary turns once the
    // agent is idle, after this rejected turn has ended.
    try { requestSessionRepair?.(str(sessionId), str(current.id)) }
    catch (error) { logger.warn?.('dsh-tavern: 安排轮次修复失败', str(current.id), str(error?.message || error)) }
    const error = new Error('会话轮次错位，本轮已取消；请重新发送，让宿主先修复会话轮次。')
    error.code = 'TAVERN_TURN_OUT_OF_ORDER'
    error.details = { sessionId: str(sessionId), chatId: str(current.id), turn: nativeTurn, maxTurn }
    logger.warn?.('dsh-tavern: 阻止会话轮次回退', JSON.stringify(error.details))
    throw error
  }

  return { repairChat, repairChatById, recoverAll, assertTurnAlignment, reserveTurns }
}

/** Wait for the running agent to go idle, then reserve the session's missing turns. */
export function createTurnRepairScheduler({ getAgent, repair, logger = console } = {}) {
  const pending = new Map()
  return function scheduleTurnRepair(sessionId, chatId) {
    const sid = str(sessionId), cid = str(chatId)
    if (!sid || !cid || typeof repair !== 'function') return Promise.resolve()
    const key = sid + '\n' + cid
    if (pending.has(key)) return pending.get(key)
    let agent
    try { agent = typeof getAgent === 'function' ? getAgent(sid) : undefined } catch {}
    const idle = typeof agent?.whenIdle === 'function'
      ? Promise.resolve().then(() => agent.whenIdle()).catch(() => {})
      : Promise.resolve()
    const task = idle
      .then(() => repair(cid, sid))
      .catch(error => { logger.warn?.('dsh-tavern: 延后修复会话轮次失败', cid, str(error?.message || error)) })
      .finally(() => { if (pending.get(key) === task) pending.delete(key) })
    pending.set(key, task)
    return task
  }
}
