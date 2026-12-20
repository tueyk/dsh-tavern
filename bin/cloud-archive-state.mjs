import os from 'node:os'
import path from 'node:path'
import { promises as fs } from 'node:fs'
import { randomBytes } from 'node:crypto'

export const CLOUD_ARCHIVE_ZERO_VAULT_KEY = Buffer.alloc(32).toString('base64url')
export const CLOUD_ARCHIVE_UPLOAD_SOURCE = 'phone_upload'
export const CLOUD_ARCHIVE_RESTORE_CACHE_NAME = 'cloud-chunk-cache'
export const CLOUD_ARCHIVE_JOB_ACTIVE = new Set(['queued', 'running'])

/** Sync-local state never lives under DSH_HOME, whose managed roots are replaced on restore. */
export function cloudArchiveStateRoot(env = process.env) {
  const override = String(env.DSH_TAVERN_CLOUD_ARCHIVE_DIR || '').trim()
  if (override) return path.resolve(override)
  const home = os.homedir()
  if (process.platform === 'win32') {
    return path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'dsh-tavern', 'cloud-archive')
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'dsh-tavern', 'cloud-archive')
  }
  return path.join(env.XDG_STATE_HOME || path.join(home, '.local', 'state'), 'dsh-tavern', 'cloud-archive')
}

export function cloudArchivePaths(env = process.env) {
  const root = cloudArchiveStateRoot(env)
  return {
    root,
    configFile: path.join(root, 'config.json'),
    secretFile: path.join(root, 'secret.json'),
    stateFile: path.join(root, 'state.json'),
    jobFile: path.join(root, 'job.json'),
    localSnapshotsDir: path.join(root, 'local-snapshots'),
    workDir: path.join(root, 'work'),
    rollbackDir: path.join(root, 'rollback'),
    cacheDir: path.join(root, CLOUD_ARCHIVE_RESTORE_CACHE_NAME),
    logsDir: path.join(root, 'logs'),
    logFile: path.join(root, 'logs', 'cloud-archive.log'),
    journalFile: path.join(root, 'apply-journal.json'),
  }
}

/** Resolve the tavern CLI installation roots used for path binding and sync scans. */
export function resolveCliRoots({ sourceRoot, env = process.env, home = os.homedir() } = {}) {
  const dshHome = path.resolve(env.DSH_HOME || env.DSH_TAVERN_CLI_HOME || path.join(home, '.dsh-tavern'))
  const appRoot = path.resolve(sourceRoot || path.join(dshHome, 'apps', 'dsh-tavern'))
  return { home, dshHome, appRoot }
}

export async function readJsonFile(file, fallback = null) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return fallback
    throw error
  }
}

export async function writeJsonFile(file, value, mode = 0o600) {
  const dir = path.dirname(file)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const temp = `${file}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`
  try {
    await fs.writeFile(temp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode })
    await fs.rename(temp, file)
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

export function normalizeCloudArchiveState(value) {
  const raw = value && typeof value === 'object' ? value : {}
  const baseline = raw.baseline && typeof raw.baseline === 'object' ? raw.baseline : null
  return {
    version: 1,
    baseline,
    visibleLocalBackupId: typeof raw.visibleLocalBackupId === 'string' && raw.visibleLocalBackupId
      ? raw.visibleLocalBackupId : null,
  }
}

export async function readCloudArchiveState(paths) {
  return normalizeCloudArchiveState(await readJsonFile(paths.stateFile, null))
}

export async function writeCloudArchiveState(paths, state) {
  const normalized = normalizeCloudArchiveState(state)
  await writeJsonFile(paths.stateFile, normalized)
  return normalized
}

export function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/** The public job projection never carries server credentials or internal paths. */
export function publicCloudArchiveJob(job) {
  if (!job || typeof job !== 'object') return null
  return JSON.parse(JSON.stringify(job))
}
