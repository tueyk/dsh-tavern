// Runtime identity written by dev-sync-cli for a local CLI overlay.
// Display only: update comparisons keep using the installed release identity.

export const DEV_RUNTIME_MARKER_FILE = '.dsh-tavern-dev-runtime.json'

const fullCommit = value => /^[0-9a-f]{40}$/i.test(String(value || ''))

export function normalizeDevRuntimeMarker(value) {
  if (!value || typeof value !== 'object') return null
  if (!fullCommit(value.commit)) return null
  const basedOnRelease = String(value.basedOnRelease || '').toLowerCase()
  if (basedOnRelease && !/^[0-9a-f]{40}$/.test(basedOnRelease)) return null
  return {
    commit: String(value.commit).toLowerCase(),
    dirty: value.dirty === true,
    basedOnRelease,
    ...(typeof value.syncedAt === 'string' && value.syncedAt ? { syncedAt: value.syncedAt } : {}),
  }
}
