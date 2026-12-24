import { randomUUID } from 'node:crypto'

export const GUIDE_LIMITS = Object.freeze({
  entries: 20,
  text: 2000,
  title: 60,
  group: 40,
  name: 80
})

const str = value => typeof value === 'string' ? value : (value === undefined || value === null ? '' : String(value))

export function normalizeGuideText(value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Guide 内容须为非空文字')
  const text = value.trim()
  if (text.length > GUIDE_LIMITS.text) throw new Error('每条 Guide 最多 ' + GUIDE_LIMITS.text + ' 字')
  return text
}

export function normalizeGuideTitle(value) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new Error('Guide 标题须为文字')
  const title = value.trim()
  if (title.length > GUIDE_LIMITS.title) throw new Error('Guide 标题最多 ' + GUIDE_LIMITS.title + ' 字')
  return title
}

export function normalizeGuideGroup(value) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new Error('单选组名称须为文字')
  const group = value.trim()
  if (group.length > GUIDE_LIMITS.group) throw new Error('单选组名称最多 ' + GUIDE_LIMITS.group + ' 字')
  return group
}

export function normalizeGuideName(value) {
  const name = typeof value === 'string' ? value.trim() : ''
  if (!name || name.length > GUIDE_LIMITS.name) throw new Error('请输入 1 至 ' + GUIDE_LIMITS.name + ' 字的方案名称')
  return name
}

export function normalizeGuideTexts(values) {
  if (!Array.isArray(values) || !values.length || values.length > GUIDE_LIMITS.entries) {
    throw new Error('方案须包含 1 至 ' + GUIDE_LIMITS.entries + ' 条非空指导')
  }
  return values.map(normalizeGuideText)
}

function safeTime(value, fallback) {
  const number = Number(value)
  return Number.isSafeInteger(number) && number > 0 ? number : fallback
}

function fallbackEntryId(scope, index) {
  return 'legacy:' + str(scope || 'guide') + ':' + String(index)
}

function validEntryId(value) {
  if (typeof value !== 'string') return ''
  const id = value.trim()
  return id && id.length <= 160 ? id : ''
}

/** Normalize one Guide entry, including the legacy string form. */
export function normalizeGuideEntry(value, { now = Date.now(), scope = 'guide', index = 0 } = {}) {
  if (typeof value === 'string') {
    return {
      id: fallbackEntryId(scope, index),
      title: '',
      text: normalizeGuideText(value),
      enabled: true,
      group: '',
      createdAt: now
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Guide 条目格式无效')
  const entry = {
    id: validEntryId(value.id) || fallbackEntryId(scope, index),
    title: normalizeGuideTitle(value.title),
    text: normalizeGuideText(value.text),
    enabled: value.enabled !== false,
    group: normalizeGuideGroup(value.group),
    createdAt: safeTime(value.createdAt, now)
  }
  const schemeId = validEntryId(value.schemeId)
  if (schemeId) entry.schemeId = schemeId
  if (schemeId && typeof value.schemeName === 'string' && value.schemeName.trim()) {
    entry.schemeName = normalizeGuideName(value.schemeName)
  }
  return entry
}

function ownerOf(entry) {
  return str(entry?.schemeId).trim()
}

function groupKey(entry) {
  const group = str(entry?.group).trim()
  return group ? ownerOf(entry) + '\u0000' + group : ''
}

function groupLabel(entry) {
  return str(entry?.group).trim()
}

/** Keep every single-choice group at exactly one enabled entry. */
export function repairGuideGroups(entries) {
  const groups = new Map()
  for (const entry of entries) {
    const key = groupKey(entry)
    if (!key) continue
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(entry)
  }
  for (const members of groups.values()) {
    const enabled = members.filter(entry => entry.enabled !== false)
    if (enabled.length === 0) {
      members[0].enabled = true
    } else if (enabled.length > 1) {
      for (const entry of enabled.slice(1)) entry.enabled = false
    }
  }
  return entries
}

export function assertGuideGroups(entries) {
  const groups = new Map()
  for (const entry of entries) {
    const key = groupKey(entry)
    if (!key) continue
    if (!groups.has(key)) groups.set(key, { label: groupLabel(entry), members: [] })
    groups.get(key).members.push(entry)
  }
  for (const group of groups.values()) {
    const enabled = group.members.filter(entry => entry.enabled !== false).length
    if (enabled === 0) throw new Error('单选组“' + group.label + '”至少需要启用一条')
    if (enabled > 1) throw new Error('单选组“' + group.label + '”只能启用一条')
  }
}

/** Strict library-scheme entry validation. */
export function normalizeGuideEntries(values, { scope = 'guide', now = Date.now(), repair = false } = {}) {
  if (!Array.isArray(values) || !values.length || values.length > GUIDE_LIMITS.entries) {
    throw new Error('方案须包含 1 至 ' + GUIDE_LIMITS.entries + ' 条条目')
  }
  const entries = values.map((value, index) => normalizeGuideEntry(value, { now, scope, index }))
  const ids = new Set()
  for (const entry of entries) {
    if (ids.has(entry.id)) throw new Error('Guide 条目标识重复，请刷新后重试')
    ids.add(entry.id)
  }
  if (repair) repairGuideGroups(entries)
  else assertGuideGroups(entries)
  return entries
}

/** Tolerant normalization for Chat guides read by projections and UI. */
export function normalizeGuideList(values, { now = Date.now(), scope = 'local' } = {}) {
  if (!Array.isArray(values)) return []
  const entries = values.map((value, index) => normalizeGuideEntry(value, {
    now, scope: typeof value === 'string' ? scope : (str(value?.schemeId).trim() || scope), index
  }))
  return repairGuideGroups(entries)
}

export function guideEntryEnabled(entry) {
  return entry?.enabled !== false
}

function cloneEntries(entries) {
  return entries.map(entry => ({ ...entry }))
}

function activeInGroup(entries, entry, exceptId = '') {
  const key = groupKey(entry)
  if (!key) return []
  return entries.filter(item => item.id !== exceptId && groupKey(item) === key && guideEntryEnabled(item))
}

/** Apply a title/text/group patch to one entry and keep group invariants. */
export function patchGuideEntry(entries, id, patch = {}, { now = Date.now() } = {}) {
  const source = Array.isArray(entries) ? entries : []
  const index = source.findIndex(entry => entry?.id === id)
  if (index < 0) throw new Error('Guide 条目不存在，请刷新后重试')
  const next = cloneEntries(source)
  const target = next[index]
  const beforeGroup = target.group
  const wasEnabled = guideEntryEnabled(target)
  if (Object.hasOwn(patch, 'title')) target.title = normalizeGuideTitle(patch.title)
  if (Object.hasOwn(patch, 'text')) target.text = normalizeGuideText(patch.text)
  if (Object.hasOwn(patch, 'group')) {
    const oldGroup = target.group
    target.group = normalizeGuideGroup(patch.group)
    if (oldGroup !== target.group && oldGroup) {
      const remaining = next.filter(entry => entry !== target && groupKey(entry) === ownerOf(target) + '\u0000' + oldGroup)
      if (wasEnabled && remaining.length > 0 && !remaining.some(guideEntryEnabled)) {
        remaining[0].enabled = true
      }
    }
    if (target.group) {
      const active = activeInGroup(next, target, target.id)
      if (wasEnabled && active.length > 0) {
        for (const entry of active) entry.enabled = false
      } else if (!wasEnabled && active.length === 0) {
        target.enabled = true
      }
    }
  }
  if (Object.hasOwn(patch, 'enabled')) {
    const enabled = patch.enabled === true
    if (enabled) {
      target.enabled = true
      for (const entry of activeInGroup(next, target, target.id)) entry.enabled = false
    } else {
      if (target.group && activeInGroup(next, target, target.id).length === 0) {
        throw new Error('单选组“' + target.group + '”只能启用一条，不能全部关闭')
      }
      target.enabled = false
    }
  }
  if (Object.hasOwn(patch, 'updatedAt')) target.updatedAt = now
  assertGuideGroups(next)
  return next
}

/** Enable or disable an entry via the same rules as editing. */
export function setGuideEntryEnabled(entries, id, enabled) {
  return patchGuideEntry(entries, id, { enabled: enabled === true })
}

/** Remove one entry; if it was its group's selected choice, select the next one. */
export function removeGuideEntry(entries, id) {
  const source = Array.isArray(entries) ? entries : []
  const target = source.find(entry => entry?.id === id)
  if (!target) throw new Error('Guide 条目不存在，请刷新后重试')
  const next = cloneEntries(source).filter(entry => entry.id !== id)
  if (target.group && guideEntryEnabled(target)) {
    const remaining = next.filter(entry => groupKey(entry) === groupKey(target))
    if (remaining.length > 0 && !remaining.some(guideEntryEnabled)) remaining[0].enabled = true
  }
  assertGuideGroups(next)
  return next
}

export function appendGuides(existing, incoming, { deduplicate = false, now = Date.now(), id = randomUUID, scope = 'local' } = {}) {
  const current = Array.isArray(existing) ? existing : []
  const normalized = Array.isArray(incoming) ? incoming : [incoming]
  const candidates = normalized.map((value, index) => {
    if (typeof value === 'string') {
      return { id: id(), title: '', text: normalizeGuideText(value), enabled: true, group: '', createdAt: now }
    }
    const entry = normalizeGuideEntry(value, { now, scope, index })
    if (!value?.id) entry.id = id()
    const group = entry.group
    if (group) {
      const active = current.some(other => ownerOf(other) === ownerOf(entry) && str(other?.group).trim() === group && guideEntryEnabled(other))
      if (active) entry.enabled = false
    }
    return entry
  })
  const additions = deduplicate ? candidates.filter(entry => !current.some(item => item.text === entry.text)) : candidates
  if (current.length + additions.length > GUIDE_LIMITS.entries) {
    throw new Error('Guide 数量已达上限（' + GUIDE_LIMITS.entries + ' 条），请先删除部分本局指导')
  }
  return repairGuideGroups([...current, ...additions])
}
