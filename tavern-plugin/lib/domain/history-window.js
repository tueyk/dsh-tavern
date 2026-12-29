// Public historyWindow plugin capability: pure value parsing and the
// request-only trimming rule for authoritative visible story rows.

export const HISTORY_WINDOW_TIMEOUT_MS = 1000

/** Parse one plugin's returned window. `rounds: null` means no constraint. */
export function parseHistoryWindowResult(value) {
  if (value === null || value === undefined || value === Infinity) return { valid: true, rounds: null }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return { valid: true, rounds: value === 0 ? 0 : value }
  }
  const kind = typeof value === 'number'
    ? String(value)
    : value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
  return {
    valid: false,
    rounds: null,
    reason: '返回值必须是 0 及以上的安全整数、null、undefined 或 Infinity（收到 ' + kind + '）',
  }
}

/**
 * Keep complete trailing story rounds from already-filtered, chronological rows.
 * Rounds follow the host's compaction grouping: a round is closed by the last
 * visible real assistant body before the next visible player input. Script-added
 * helper messages and extra assistant bodies stay in the round they belong to,
 * and rows without a visible body neither form nor consume a round. Trailing
 * player rows without a completed round are incomplete and are omitted.
 */
export function selectRecentHistoryRounds(entries, rounds) {
  if (!Array.isArray(entries) || entries.length === 0) return []
  if (rounds === null || rounds === undefined || rounds === Infinity) return entries
  if (typeof rounds !== 'number' || !Number.isSafeInteger(rounds) || rounds < 0) return entries
  if (rounds === 0) return []
  const groups = []
  let current = null
  for (const entry of entries) {
    if (!entry) continue
    const text = typeof entry.text === 'string' ? entry.text.trim() : ''
    if (entry.role === 'user') {
      const attachments = Array.isArray(entry.row?.inputAttachments) ? entry.row.inputAttachments.length : 0
      if (!text && attachments === 0) continue
      if (current?.hasAssistant) {
        groups.push(current.entries)
        current = null
      }
      if (!current) current = { entries: [], hasAssistant: false }
      current.entries.push(entry)
      continue
    }
    if (entry.role !== 'assistant' || !text) continue
    if (!current) current = { entries: [], hasAssistant: false }
    current.entries.push(entry)
    // Only a real story assistant closes a round; helper-script rows are carried
    // with the round they were appended to.
    if (!entry.row || entry.row.role === 'assistant') current.hasAssistant = true
  }
  if (current?.hasAssistant) groups.push(current.entries)
  return groups.slice(Math.max(0, groups.length - rounds)).flat()
}
