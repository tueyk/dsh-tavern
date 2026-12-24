import { randomUUID } from 'node:crypto'
import {
  GUIDE_LIMITS, appendGuides, guideEntryEnabled, normalizeGuideEntry, normalizeGuideList,
  patchGuideEntry, removeGuideEntry
} from './guide-content.js'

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

export function createConversationGuides({ chats, library, isPlay, now = Date.now }) {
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

  async function syncSchemeToChats(scheme, { remove = false } = {}) {
    let affected = 0
    let failed = 0
    let records = []
    try { records = await linkedChatsFor(scheme.id) } catch (error) {
      console.warn('dsh-tavern: 查找使用 Guide 方案的对局失败：' + str(error?.message || error))
      return { affected: 0, failed: 1 }
    }
    for (const record of records) {
      const chatId = str(record.chatId || record.id || record.chat?.id)
      if (!chatId) continue
      const expected = reconcileChatGuides(record.guides, scheme, { remove })
      if (sameJson(expected, record.guides)) continue
      try {
        const saved = await chats.update(chatId, current => {
          if (!Array.isArray(current?.guides)) return undefined
          const next = reconcileChatGuides(current.guides, scheme, { remove })
          if (sameJson(next, current.guides)) return current
          current.guides = next
          current.updatedAt = now()
          return current
        }, { source: remove ? 'guide.library.delete' : 'guide.library.sync' })
        if (saved) affected += 1
      } catch (error) {
        failed += 1
        console.warn('dsh-tavern: 同步 Guide 方案到对局失败（' + chatId + '）：' + str(error?.message || error))
      }
    }
    return { affected, failed }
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

  async function deleteLibrary(input = {}) {
    const removed = await library.remove(input)
    const synced = await syncSchemeToChats({ id: removed.id, name: removed.name, entries: [] }, { remove: true })
    return { item: removed, ...synced }
  }

  async function listLibrary() {
    const items = await library.list()
    const usage = {}
    let records = []
    try { records = await linkedRecords() } catch (error) {
      console.warn('dsh-tavern: 统计 Guide 方案使用对局失败：' + str(error?.message || error))
    }
    for (const record of records) {
      const schemes = new Set((Array.isArray(record.guides) ? record.guides : [])
        .map(entry => entry?.schemeId)
        .filter(id => typeof id === 'string' && id))
      for (const id of schemes) usage[id] = (usage[id] || 0) + 1
    }
    return { items, usage }
  }

  async function loadGuideLibrary(sessionId, id) {
    const item = await library.get(id)
    const chat = await find(sessionId)
    const guides = normalizeGuideList(chat.guides, { now: now(), scope: 'local' })
    const linked = guides.some(entry => entry.schemeId === item.id)
    if (!linked && guides.length + item.entries.length > GUIDE_LIMITS.entries) {
      throw new Error('Guide 数量已达上限（' + GUIDE_LIMITS.entries + ' 条），请先在本局移除部分条目或方案')
    }
    return await change(chat, 'guide.library.load', (current) => {
      if (current.some(entry => entry.schemeId === item.id)) return reconcileChatGuides(current, item)
      return [...current, ...mirrorEntries(item)]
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
      await updateLibraryEntry(entry, patch)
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
    await change(chat, 'guide.library.save', () => mirrorEntries(item))
    return item
  }

  return {
    add, remove, load: loadGuideLibrary, save,
    createLibrary, updateLibrary, deleteLibrary, listLibrary,
    updateEntry, move, unlink
  }
}
