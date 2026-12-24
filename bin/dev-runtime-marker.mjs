// Runtime identity written by dev-sync-cli for a local CLI overlay.
// Display only: update comparisons keep using the installed release identity.
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'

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

function readReleaseCommit(app) {
  try {
    const commit = String(JSON.parse(readFileSync(path.join(app, '.dsh-tavern-release.json'), 'utf8'))?.commit || '').toLowerCase()
    return /^[0-9a-f]{40}$/.test(commit) ? commit : ''
  } catch {
    return ''
  }
}

export function writeDevRuntimeMarker(app, { commit, dirty = false, syncedAt = new Date().toISOString() } = {}) {
  const marker = normalizeDevRuntimeMarker({
    commit,
    dirty: dirty === true,
    basedOnRelease: readReleaseCommit(app),
    syncedAt,
  })
  if (!marker) throw new Error('源码提交标记无效')
  const target = path.join(app, DEV_RUNTIME_MARKER_FILE)
  const temporary = target + '.dev-sync-' + process.pid
  try {
    writeFileSync(temporary, JSON.stringify(marker, null, 2) + '\n')
    renameSync(temporary, target)
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary)
  }
  return marker
}
