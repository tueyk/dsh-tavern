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
 * Keep complete trailing rounds from already-filtered, chronological rows.
 * A round closes at each visible assistant body; pending player inputs before
 * it (including the opening greeting with none) belong to that round. Trailing
 * player rows without an assistant are incomplete and are omitted.
 */
export function selectRecentHistoryRounds(entries, rounds) {
  if (!Array.isArray(entries) || entries.length === 0) return []
  if (rounds === null || rounds === undefined || rounds === Infinity) return entries
  if (typeof rounds !== 'number' || !Number.isSafeInteger(rounds) || rounds < 0) return entries
  if (rounds === 0) return []
  const groups = []
  let pending = []
  for (const entry of entries) {
    if (!entry) continue
    if (entry.role === 'user') {
      pending.push(entry)
      continue
    }
    if (entry.role !== 'assistant') continue
    groups.push(pending.length ? [...pending, entry] : [entry])
    pending = []
  }
  return groups.slice(Math.max(0, groups.length - rounds)).flat()
}
