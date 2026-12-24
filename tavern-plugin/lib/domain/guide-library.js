import { randomUUID } from 'node:crypto'
import { normalizeGuideEntries, normalizeGuideName, repairGuideGroups } from './guide-content.js'

const PATH = 'temporary-guide-library.json'

function safeTime(value, fallback) {
  const number = Number(value)
  return Number.isSafeInteger(number) && number > 0 ? number : fallback
}

function normalizeStoredItem(raw, now) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : ''
  if (!id) return null
  const createdAt = safeTime(raw.createdAt, now)
  let name
  try { name = normalizeGuideName(raw.name) } catch { return null }
  const source = Array.isArray(raw.entries) ? raw.entries : (Array.isArray(raw.guides) ? raw.guides : null)
  if (!source || source.length === 0 || source.length > 20) return null
  let entries
  try {
    entries = normalizeGuideEntries(source, { scope: id, now: createdAt, repair: true })
  } catch {
    return null
  }
  return {
    id,
    name,
    entries,
    guides: entries.map(entry => entry.text),
    createdAt,
    updatedAt: Math.max(createdAt, safeTime(raw.updatedAt, createdAt))
  }
}

function decodeState(value, now) {
  const items = []
  if (Array.isArray(value?.items)) {
    for (const raw of value.items) {
      const item = normalizeStoredItem(raw, now)
      if (item) items.push(item)
    }
  }
  return { version: 2, items }
}

function cloneItem(item) {
  return {
    ...item,
    entries: item.entries.map(entry => ({ ...entry })),
    guides: [...item.guides]
  }
}

export function createGuideLibrary({ store, now = Date.now }) {
  async function readState() {
    return decodeState(await store.readJson(PATH), now())
  }

  async function list() {
    return (await readState()).items.map(cloneItem)
  }

  async function get(id) {
    const item = (await list()).find(entry => entry.id === id)
    if (!item) throw new Error('指导方案不存在，请刷新指导库')
    return item
  }

  async function create(name, guides, options = {}) {
    const normalizedName = normalizeGuideName(name)
    const id = randomUUID()
    const entries = normalizeGuideEntries(Array.isArray(guides) ? guides : [], {
      scope: id,
      now: now(),
      repair: options.repair === true
    })
    const createdAt = now()
    const item = {
      id,
      name: normalizedName,
      entries,
      guides: entries.map(entry => entry.text),
      createdAt,
      updatedAt: createdAt
    }
    const saved = await store.updateJson(PATH, value => {
      const state = decodeState(value, createdAt)
      return { version: 2, items: [...state.items, item] }
    })
    return cloneItem((saved?.items || []).find(entry => entry.id === item.id) || item)
  }

  async function save(name, guides) {
    return await create(name, guides, { repair: true })
  }

  async function update(input) {
    let updated
    const at = now()
    await store.updateJson(PATH, value => {
      const state = decodeState(value, at)
      const item = state.items.find(entry => entry.id === input?.id)
      if (!item) throw new Error('Guide 方案不存在，请刷新后重试')
      if (JSON.stringify(item) !== JSON.stringify(input.expected)) throw new Error('方案已被修改，请刷新后重试')
      if (Object.hasOwn(input, 'name')) item.name = normalizeGuideName(input.name)
      if (Object.hasOwn(input, 'entries')) {
        item.entries = normalizeGuideEntries(input.entries, { scope: item.id, now: at })
      } else if (Object.hasOwn(input, 'guides')) {
        // Compatibility for a pre-entry client: preserve IDs and pick one entry per group.
        const legacyEntries = Array.isArray(input.guides) ? input.guides : []
        const next = legacyEntries.map((text, index) => {
          const previous = item.entries[index]
          return {
            id: previous?.id || 'legacy:' + item.id + ':' + String(index),
            title: previous?.title || '',
            text,
            enabled: true,
            group: previous?.group || '',
            createdAt: previous?.createdAt || at
          }
        })
        item.entries = repairGuideGroups(normalizeGuideEntries(next, { scope: item.id, now: at, repair: true }))
      }
      item.guides = item.entries.map(entry => entry.text)
      item.updatedAt = at
      updated = cloneItem(item)
      return { version: 2, items: state.items }
    })
    return updated
  }

  async function remove(input) {
    let removed
    const at = now()
    await store.updateJson(PATH, value => {
      const state = decodeState(value, at)
      const item = state.items.find(entry => entry.id === input?.id)
      if (!item) throw new Error('Guide 方案不存在，请刷新后重试')
      if (JSON.stringify(item) !== JSON.stringify(input.expected)) throw new Error('方案已被修改，请刷新后重试')
      removed = cloneItem(item)
      return { version: 2, items: state.items.filter(entry => entry.id !== item.id) }
    })
    return removed
  }

  return { list, save, create, get, update, remove }
}
