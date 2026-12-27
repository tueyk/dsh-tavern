import { randomUUID } from 'node:crypto'
import {
  GUIDE_LIMITS, appendGuides, guideEntryEnabled, normalizeGuideList,
  patchGuideEntry, removeGuideEntry
} from './guide-content.js'
import { guideCardKeyOf } from './guide-card-preferences.js'

const str = value => typeof value === 'string' ? value : (value === undefined || value === null ? '' : String(value))

function sameJson(left, right) {
  return JSON.stringify(left) === JSON.stringify(right)
}

function scopeOf(entry) {
  return entry?.schemeId ? 'scheme:' + str(entry.schemeId) : 'local'
}

function mirrorEntries(scheme) {
  return scheme.entries.map(entry => ({
    ...entry,
    schemeId: scheme.id,
    schemeName: scheme.name
  }))
}

/** Replace one linked scheme's entries as a block, preserving local and other schemes. */
export function reconcileChatGuides(guides, scheme, { remove = false } = {}) {
  if (!Array.isArray(guides)) return guides
  const indexes = []
  for (let index = 0; index < guides.length; index++) {
    if (guides[index]?.schemeId === scheme.id) indexes.push(index)
  }
  if (indexes.length === 0) return guides
  const firstIndex = indexes[0]
  const without = guides.filter(entry => entry?.schemeId !== scheme.id)
  let before = 0
  for (let index = 0; index < firstIndex; index++) {
    if (guides[index]?.schemeId !== scheme.id) before += 1
  }
  const mirrors = remove ? [] : mirrorEntries(scheme)
  return [...without.slice(0, before), ...mirrors, ...without.slice(before)]
}

/**
 * Resolve one character card's switches against the current scheme.
 * Known switches stay put; new entries inherit library defaults, except that an
 * existing selection in a single-choice group is never displaced by a new member.
 * A group whose selected entry disappeared falls back to the library's selected default.
 */
export function resolveGuideCardStates(entries, knownStates) {
  const source = Array.isArray(entries) ? entries : []
  const known = knownStates && typeof knownStates === 'object' && !Array.isArray(knownStates) ? knownStates : null
  const states = {}
  for (const entry of source) {
    states[entry.id] = known && Object.hasOwn(known, entry.id) ? known[entry.id] === true : entry.enabled !== false
  }
  const groups = new Map()
  for (const entry of source) {
    const group = str(entry.group).trim()
    if (!group) continue
    if (!groups.has(group)) groups.set(group, [])
    groups.get(group).push(entry)
  }
  for (const members of groups.values()) {
    const knownSelected = known ? members.find(entry => Object.hasOwn(known, entry.id) && known[entry.id] === true) : null
    const fallback = members.find(entry => entry.enabled !== false) || members[0]
    const selected = knownSelected || fallback
    for (const entry of members) states[entry.id] = entry.id === selected.id
  }
  return states
}

function effectiveScheme(scheme, states) {
  return {
    ...scheme,
    entries: scheme.entries.map(entry => ({ ...entry, enabled: states[entry.id] === true }))
  }
}

function cardKeyOf(record) {
  return guideCardKeyOf({ cardPath: record.cardPath || record.cardId, id: record.chatId || record.id })
}

export function createConversationGuides({ chats, library, preferences, isPlay, now = Date.now }) {
  function requirePlay(chat) {
    if (!chat || !isPlay(chat)) throw new Error('请先打开游玩会话')
    return chat
  }
  async function find(sessionId) { return requirePlay(await chats.forSession(sessionId)) }

  async function linkedRecords() {
    if (typeof chats.listLinked !== 'function') return []
    return await chats.listLinked()
  }

  async function currentGuides(sessionId) {
    const chat = await find(sessionId)
    return normalizeGuideList(chat.guides, { now: now(), scope: 'local' })
  }

  function statesFromGuides(guides, schemeId) {
    const states = {}
    for (const entry of normalizeGuideList(guides, { now: now(), scope: 'local' })) {
      if (entry.schemeId === schemeId) states[entry.id] = guideEntryEnabled(entry)
    }
    return states
  }

  function latestRecord(records) {
    let latest = null
    for (const record of records) {
      if (latest === null || (Number(record.updatedAt) || 0) > (Number(latest.updatedAt) || 0)) latest = record
    }
    return latest
  }

  async function change(chat, source, edit, metadata = {}) {
    const before = normalizeGuideList(chat.guides, { now: now(), scope: 'local' })
    const next = edit(before, chat)
    const saved = await chats.update(chat.id, current => {
      requirePlay(current)
      if (current.sessionId !== chat.sessionId) throw new Error('会话已变化，请刷新后重试')
      const live = normalizeGuideList(current.guides, { now: now(), scope: 'local' })
      const liveNext = edit(live, current)
      if (sameJson(liveNext, current.guides)) return undefined
      current.guides = liveNext
      current.updatedAt = now()
      return current
    }, { source })
    if (saved) return requirePlay(saved).guides
    const fallback = await requirePlay(await chats.forSession(chat.sessionId))
    return normalizeGuideList(fallback.guides, { now: now(), scope: 'local' })
    // `before` and `next` also validate the edit before entering the durable mutation.
    // They are intentionally not returned when another writer advanced the Chat.
  }

  async function linkedChatsFor(schemeId) {
    const records = await linkedRecords()
    return records.filter(record => Array.isArray(record.guides)
      && record.guides.some(entry => entry?.schemeId === schemeId))
  }

  async function applySchemeToRecords(records, scheme, { remove = false, source = 'guide.library.sync' } = {}) {
    let affected = 0
    let failed = 0
    for (const record of records) {
      const chatId = str(record.chatId || record.id || record.chat?.id)
      if (!chatId) continue
      const expected = reconcileChatGuides(record.guides, scheme, { remove })
      if (sameJson(expected, record.guides)) continue
      try {
        const saved = await chats.update(chatId, current => {
          if (!Array.isArray(current?.guides)) return undefined
          const next = reconcileChatGuides(current.guides, scheme, { remove })
          if (sameJson(next, current.guides)) return undefined
          current.guides = next
          current.updatedAt = now()
          return current
        }, { source })
        if (saved) affected += 1
      } catch (error) {
        failed += 1
        console.warn('dsh-tavern: 同步 Guide 方案到对局失败（' + chatId + '）：' + str(error?.message || error))
      }
    }
    return { affected, failed }
  }

  async function ensureCardPreference(cardKey, scheme, { seedStates } = {}) {
    let resolved
    await preferences.update((cards, at) => {
      const existing = cards[cardKey]?.[scheme.id]
      resolved = resolveGuideCardStates(scheme.entries, existing ? existing.states : seedStates)
      if (!existing || !sameJson(existing.states, resolved)) {
        if (!cards[cardKey]) cards[cardKey] = {}
        cards[cardKey][scheme.id] = { states: resolved, updatedAt: at }
      }
    })
    return resolved
  }

  async function seedStatesForExistingCard(cardKey, schemeId, fallbackGuides) {
    try {
      const rows = (await linkedChatsFor(schemeId)).filter(record => cardKeyOf(record) === cardKey)
      const latest = latestRecord(rows)
      if (latest) return statesFromGuides(latest.guides, schemeId)
    } catch (error) {
      console.warn('dsh-tavern: 读取角色卡 Guide 原始开关失败：' + str(error?.message || error))
    }
    return statesFromGuides(fallbackGuides, schemeId)
  }

  function resolveForCard(cards, scheme, cardKey, records, at) {
    const existing = cards[cardKey]?.[scheme.id]
    let raw = existing ? existing.states : undefined
    if (!existing) {
      const latest = latestRecord(records)
      if (latest) raw = statesFromGuides(latest.guides, scheme.id)
    }
    const resolved = resolveGuideCardStates(scheme.entries, raw)
    if (!existing || !sameJson(existing.states, resolved)) {
      if (!cards[cardKey]) cards[cardKey] = {}
      cards[cardKey][scheme.id] = { states: resolved, updatedAt: at }
    }
    return resolved
  }

  async function migrateLegacyCards(items, records) {
    const byId = new Map(items.map(item => [item.id, item]))
    const grouped = new Map()
    for (const record of records) {
      if (!Array.isArray(record.guides)) continue
      const key = cardKeyOf(record)
      if (!key) continue
      const schemeIds = new Set(record.guides.map(entry => entry?.schemeId).filter(id => typeof id === 'string' && id))
      for (const schemeId of schemeIds) {
        if (!byId.has(schemeId)) continue
        if (!grouped.has(schemeId)) grouped.set(schemeId, new Map())
        const cards = grouped.get(schemeId)
        if (!cards.has(key)) cards.set(key, [])
        cards.get(key).push(record)
      }
    }
    if (!grouped.size) return []
    const pending = []
    try {
      await preferences.update((cards, at) => {
        for (const [schemeId, byCard] of grouped) {
          const scheme = byId.get(schemeId)
          for (const [cardKey, rows] of byCard) {
            if (cards[cardKey]?.[schemeId]) continue
            const states = resolveForCard(cards, scheme, cardKey, rows, at)
            pending.push({ scheme, rows, states })
          }
        }
      })
    } catch (error) {
      console.warn('dsh-tavern: 迁移角色卡 Guide 开关失败：' + str(error?.message || error))
      return []
    }
    for (const entry of pending) {
      await applySchemeToRecords(entry.rows, effectiveScheme(entry.scheme, entry.states), { source: 'guide.card.migration' })
    }
    return pending
  }

  async function syncSchemeToChats(scheme, { remove = false } = {}) {
    let records = []
    try { records = await linkedChatsFor(scheme.id) } catch (error) {
      console.warn('dsh-tavern: 查找使用 Guide 方案的对局失败：' + str(error?.message || error))
      return { affected: 0, failed: 1 }
    }
    if (remove) {
      const result = await applySchemeToRecords(records, scheme, { remove: true, source: 'guide.library.delete' })
      try { await preferences.removeScheme(scheme.id) } catch (error) {
        console.warn('dsh-tavern: 清理 Guide 角色卡开关失败：' + str(error?.message || error))
      }
      return result
    }
    const grouped = new Map()
    for (const record of records) {
      const key = cardKeyOf(record)
      if (!key) continue
      if (!grouped.has(key)) grouped.set(key, [])
      grouped.get(key).push(record)
    }
    const statesByCard = new Map()
    try {
      await preferences.update((cards, at) => {
        for (const [cardKey, rows] of grouped) statesByCard.set(cardKey, resolveForCard(cards, scheme, cardKey, rows, at))
      })
    } catch (error) {
      console.warn('dsh-tavern: 保存角色卡 Guide 开关失败：' + str(error?.message || error))
      return { affected: 0, failed: Math.max(1, records.length) }
    }
    let affected = 0
    let failed = 0
    for (const [cardKey, rows] of grouped) {
      const effective = effectiveScheme(scheme, statesByCard.get(cardKey))
      const result = await applySchemeToRecords(rows, effective, { source: 'guide.library.sync' })
      affected += result.affected
      failed += result.failed
    }
    return { affected, failed }
  }

  async function syncSchemeToCardChats(scheme, cardKey, states) {
    let records = []
    try {
      records = (await linkedChatsFor(scheme.id)).filter(record => cardKeyOf(record) === cardKey)
    } catch (error) {
      console.warn('dsh-tavern: 查找角色卡使用 Guide 方案的存档失败：' + str(error?.message || error))
      return { affected: 0, failed: 1 }
    }
    return await applySchemeToRecords(records, effectiveScheme(scheme, states), { source: 'guide.card.preference' })
  }

  async function updateLibrary(input = {}) {
    const item = await library.update(input)
    const synced = await syncSchemeToChats(item)
    return { item, ...synced }
  }

  async function createLibrary(input = {}) {
    const item = await library.create(input.name, Array.isArray(input.entries) ? input.entries : (Array.isArray(input.guides) ? input.guides : []), {
      repair: input.repair === true
    })
    return { item, affected: 0, failed: 0 }
  }

  async function duplicateLibrary(input = {}) {
    const item = await library.duplicate(input)
    return { item, affected: 0, failed: 0 }
  }

  async function deleteLibrary(input = {}) {
    const removed = await library.remove(input)
    const synced = await syncSchemeToChats({ id: removed.id, name: removed.name, entries: [] }, { remove: true })
    return { item: removed, ...synced }
  }

  async function listLibrary() {
    const items = await library.list()
    const usage = {}
    const cardUsage = {}
    const cardSets = {}
    let records = []
    try { records = await linkedRecords() } catch (error) {
      console.warn('dsh-tavern: 统计 Guide 方案使用对局失败：' + str(error?.message || error))
    }
    await migrateLegacyCards(items, records)
    for (const record of records) {
      if (!Array.isArray(record.guides)) continue
      const schemes = new Set(record.guides.map(entry => entry?.schemeId).filter(id => typeof id === 'string' && id))
      const cardKey = cardKeyOf(record)
      for (const id of schemes) {
        usage[id] = (usage[id] || 0) + 1
        if (cardKey) {
          if (!cardSets[id]) cardSets[id] = new Set()
          cardSets[id].add(cardKey)
        }
      }
    }
    for (const [id, cards] of Object.entries(cardSets)) cardUsage[id] = cards.size
    return { items, usage, cardUsage }
  }

  async function loadGuideLibrary(sessionId, id) {
    const item = await library.get(id)
    const chat = await find(sessionId)
    const guides = normalizeGuideList(chat.guides, { now: now(), scope: 'local' })
    const linked = guides.some(entry => entry.schemeId === item.id)
    if (!linked && guides.length + item.entries.length > GUIDE_LIMITS.entries) {
      throw new Error('Guide 数量已达上限（' + GUIDE_LIMITS.entries + ' 条），请先在本局移除部分条目或方案')
    }
    const cardKey = guideCardKeyOf(chat)
    if (!cardKey) throw new Error('当前对局没有关联角色卡，无法保存 Guide 开关')
    const seedStates = linked ? await seedStatesForExistingCard(cardKey, item.id, guides) : undefined
    const states = await ensureCardPreference(cardKey, item, { seedStates })
    const effective = effectiveScheme(item, states)
    return await change(chat, 'guide.library.load', (current) => {
      if (current.some(entry => entry.schemeId === item.id)) return reconcileChatGuides(current, effective)
      return [...current, ...mirrorEntries(effective)]
    })
  }

  async function updateLibraryEntry(entry, patch) {
    const scheme = await library.get(entry.schemeId)
    const nextEntries = patchGuideEntry(scheme.entries, entry.id, patch, { now: now() })
    if (nextEntries.length === 0) throw new Error('Guide 方案至少保留一条条目')
    const updated = await library.update({ id: scheme.id, expected: scheme, entries: nextEntries })
    await syncSchemeToChats(updated)
    return updated
  }

  async function setCardEntryEnabled(sessionId, entry, enabled) {
    const chat = await find(sessionId)
    const scheme = await library.get(entry.schemeId)
    const cardKey = guideCardKeyOf(chat)
    if (!cardKey) throw new Error('当前对局没有关联角色卡，无法保存 Guide 开关')
    const before = await preferences.read()
    const legacyRaw = before[cardKey]?.[scheme.id] ? null : await seedStatesForExistingCard(cardKey, scheme.id, chat.guides)
    let states
    await preferences.update((cards, at) => {
      const existing = cards[cardKey]?.[scheme.id]
      const raw = existing ? existing.states : legacyRaw
      const current = resolveGuideCardStates(scheme.entries, raw)
      const effective = scheme.entries.map(item => ({ ...item, enabled: current[item.id] === true }))
      const nextEntries = patchGuideEntry(effective, entry.id, { enabled: enabled === true }, { now: now() })
      states = {}
      for (const item of nextEntries) states[item.id] = item.enabled !== false
      if (!cards[cardKey]) cards[cardKey] = {}
      cards[cardKey][scheme.id] = { states, updatedAt: at }
    })
    return await syncSchemeToCardChats(scheme, cardKey, states)
  }

  async function updateEntry(sessionId, input = {}) {
    const id = str(input.id)
    if (!id) throw new Error('缺少要修改的 Guide 条目')
    const patch = {}
    for (const key of ['title', 'text', 'group', 'enabled']) {
      if (Object.hasOwn(input, key)) patch[key] = input[key]
    }
    if (!Object.keys(patch).length) throw new Error('没有要修改的 Guide 内容')
    const chat = await find(sessionId)
    const guides = normalizeGuideList(chat.guides, { now: now(), scope: 'local' })
    const entry = guides.find(item => item.id === id)
    if (!entry) throw new Error('Guide 条目不存在，请刷新后重试')
    if (entry.schemeId) {
      const contentPatch = { ...patch }
      delete contentPatch.enabled
      if (Object.keys(contentPatch).length) await updateLibraryEntry(entry, contentPatch)
      if (Object.hasOwn(patch, 'enabled')) await setCardEntryEnabled(sessionId, entry, patch.enabled)
      return await currentGuides(sessionId)
    }
    return await change(chat, 'guide.update', (current) => patchGuideEntry(current, id, patch, { now: now() }))
  }

  async function remove(sessionId, selection = {}) {
    const chat = await find(sessionId)
    const guides = normalizeGuideList(chat.guides, { now: now(), scope: 'local' })
    let id = typeof selection.id === 'string' && selection.id ? selection.id : ''
    if (!id) {
      const index = selection.index
      if (!Number.isInteger(index) || index < 0 || index >= guides.length) throw new Error('Guide 序号无效，请刷新后重试')
      const candidate = guides[index]
      if (selection.expected && !sameJson(selection.expected, candidate)) throw new Error('Guide 已变化，请刷新后重试')
      id = candidate.id
    }
    const entry = guides.find(item => item.id === id)
    if (!entry) throw new Error('Guide 条目不存在，请刷新后重试')
    if (entry.schemeId) {
      const scheme = await library.get(entry.schemeId)
      if (scheme.entries.length <= 1) throw new Error('Guide 方案至少保留一条条目，请在 Guide 库中删除整个方案')
      const nextEntries = removeGuideEntry(scheme.entries, id)
      const updated = await library.update({ id: scheme.id, expected: scheme, entries: nextEntries })
      await syncSchemeToChats(updated)
      return await currentGuides(sessionId)
    }
    return await change(chat, 'guide.delete', (current) => removeGuideEntry(current, id))
  }

  async function add(sessionId, input) {
    const chat = await find(sessionId)
    return await change(chat, 'guide.add', (current) => {
      const incoming = typeof input === 'string' ? { text: input } : {
        ...(input || {}),
        id: randomUUID()
      }
      return appendGuides(current, [incoming], { now: now(), scope: 'local' })
    })
  }

  async function move(sessionId, input = {}) {
    const id = str(input.id)
    if (!id) throw new Error('缺少要移动的 Guide 条目')
    let delta = Number(input.delta)
    if (!Number.isSafeInteger(delta) || delta === 0) {
      delta = input.direction === 'up' ? -1 : (input.direction === 'down' ? 1 : 0)
    }
    if (delta !== 1 && delta !== -1) throw new Error('Guide 移动方向无效')
    const chat = await find(sessionId)
    const guides = normalizeGuideList(chat.guides, { now: now(), scope: 'local' })
    const index = guides.findIndex(entry => entry.id === id)
    if (index < 0) throw new Error('Guide 条目不存在，请刷新后重试')
    const entry = guides[index]
    const neighborIndex = index + delta
    const neighbor = guides[neighborIndex]
    if (!neighbor) return guides
    if (scopeOf(neighbor) !== scopeOf(entry)) throw new Error('只能在所属方案或本局条目内调整顺序')
    if (entry.schemeId) {
      const scheme = await library.get(entry.schemeId)
      const schemeIndex = scheme.entries.findIndex(item => item.id === id)
      const targetIndex = schemeIndex + delta
      if (schemeIndex < 0) throw new Error('Guide 条目不存在，请刷新后重试')
      if (targetIndex < 0 || targetIndex >= scheme.entries.length) return guides
      const entries = scheme.entries.slice()
      const swap = entries[targetIndex]
      entries[targetIndex] = entries[schemeIndex]
      entries[schemeIndex] = swap
      const updated = await library.update({ id: scheme.id, expected: scheme, entries })
      await syncSchemeToChats(updated)
      return await currentGuides(sessionId)
    }
    return await change(chat, 'guide.move', (current) => {
      const liveIndex = current.findIndex(item => item.id === id)
      if (liveIndex < 0) throw new Error('Guide 条目不存在，请刷新后重试')
      const liveNeighborIndex = liveIndex + delta
      const liveNeighbor = current[liveNeighborIndex]
      if (!liveNeighbor || scopeOf(liveNeighbor) !== 'local' || current[liveIndex].schemeId) return current
      const next = current.slice()
      next[liveIndex] = current[liveNeighborIndex]
      next[liveNeighborIndex] = current[liveIndex]
      return next
    })
  }

  async function unlink(sessionId, schemeId) {
    if (!str(schemeId)) throw new Error('缺少要移除的共享 Guide 方案')
    const chat = await find(sessionId)
    return await change(chat, 'guide.library.unlink', (current) => current.filter(entry => entry.schemeId !== schemeId))
  }

  async function save(sessionId, name) {
    const chat = await find(sessionId)
    const guides = normalizeGuideList(chat.guides, { now: now(), scope: 'local' })
    if (!guides.length) throw new Error('本局还没有可保存的 Guide')
    if (guides.some(entry => entry.schemeId)) {
      throw new Error('本局已有共享方案，请在 Guide 库中直接创建或修改方案')
    }
    const item = await library.create(name, guides.map(entry => ({
      id: entry.id, title: entry.title, text: entry.text, enabled: entry.enabled, group: entry.group, createdAt: entry.createdAt
    })), { repair: true })
    const cardKey = guideCardKeyOf(chat)
    const states = {}
    for (const entry of item.entries) states[entry.id] = entry.enabled !== false
    if (cardKey) {
      await preferences.update((cards, at) => {
        if (!cards[cardKey]) cards[cardKey] = {}
        cards[cardKey][item.id] = { states, updatedAt: at }
      })
    }
    await change(chat, 'guide.library.save', () => mirrorEntries(item))
    return item
  }

  return {
    add, remove, load: loadGuideLibrary, save,
    createLibrary, updateLibrary, deleteLibrary, listLibrary, duplicateLibrary,
    updateEntry, move, unlink
  }
}
