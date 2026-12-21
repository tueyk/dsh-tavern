import path from 'node:path'
import { promises as fs } from 'node:fs'
import { cloudArchivePaths } from '../../../bin/cloud-archive-state.mjs'
import { redactDiagnostic } from './mvu-diagnostics.js'

const SYNC_EXPORT_BUDGET = 1024 * 1024
const JOBS_BUDGET = 192 * 1024
const LOG_BUDGET = 448 * 1024
const ANDROID_FILE_BUDGET = 256 * 1024
const ANDROID_MAX_FILES = 8
const README_MARGIN = 8192

/** Mask secrets, server hosts, user names and app directories in exported sync diagnostics. */
export function redactSyncText(value) {
  return redactDiagnostic(String(value ?? ''))
    .replace(/\b(https?:\/\/)[^\s"'<>/]+/gi, '$1[服务器]')
    .replace(/\b(\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?\b/g, (match, address) => address === '127.0.0.1' ? match : '[地址]')
    .replace(/([A-Za-z]:[\\/]+Users[\\/]+)[^\\/\s"'<>]+/gi, '$1[用户]')
    .replace(/(\/Users\/)[^/\s"'<>]+/g, '$1[用户]')
    .replace(/(\/home\/)[^/\s"'<>]+/g, '$1[用户]')
    .replace(/(\/data\/(?:user\/\d+|data)\/)[^/\s"'<>]+/g, '$1[应用]')
}

async function readTailText(file, maxBytes) {
  let handle = null
  try {
    handle = await fs.open(file, 'r')
    const stat = await handle.stat()
    if (!stat.isFile()) return null
    const length = Math.min(stat.size, maxBytes)
    if (length <= 0) return { text: '', truncated: stat.size > 0 }
    const buffer = Buffer.alloc(length)
    const start = stat.size - length
    const { bytesRead } = await handle.read(buffer, 0, length, start)
    let text = buffer.subarray(0, bytesRead).toString('utf8')
    if (start > 0) {
      const newline = text.indexOf('\n')
      text = newline >= 0 ? text.slice(newline + 1) : ''
    }
    return { text, truncated: start > 0 }
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    return { error: true }
  } finally {
    if (handle) await handle.close().catch(() => {})
  }
}

async function androidCandidates(dir) {
  const candidates = [{ path: 'sync/android/jobs.jsonl', file: path.join(dir, 'jobs.jsonl'), cap: JOBS_BUDGET }]
  const dirents = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
  const logs = []
  for (const dirent of dirents) {
    if (!dirent.isFile() || !dirent.name.endsWith('.log') || !/^[A-Za-z0-9._-]+$/.test(dirent.name)) continue
    const file = path.join(dir, dirent.name)
    const stat = await fs.stat(file).catch(() => null)
    if (!stat || !stat.isFile() || stat.size <= 0) continue
    logs.push({ name: dirent.name, file, mtimeMs: stat.mtimeMs })
  }
  logs.sort((a, b) => b.mtimeMs - a.mtimeMs)
  for (const log of logs.slice(0, ANDROID_MAX_FILES)) {
    candidates.push({ path: 'sync/android/' + log.name, file: log.file, cap: ANDROID_FILE_BUDGET })
  }
  return candidates
}

function pcCandidates(env) {
  const paths = cloudArchivePaths(env)
  return [
    { path: 'sync/pc/jobs.jsonl', file: path.join(paths.logsDir, 'jobs.jsonl'), cap: JOBS_BUDGET },
    { path: 'sync/pc/cloud-archive.log', file: paths.logFile, cap: LOG_BUDGET },
    { path: 'sync/pc/cloud-archive.log.1', file: paths.logFile + '.1', cap: LOG_BUDGET },
  ]
}

/**
 * Read the current device's cloud archive sync diagnostics without any secrets or archive content.
 * The returned notes are for the outer export README. This never throws for missing logs.
 */
export async function collectCloudArchiveDiagnostics({ env = process.env, platform = process.platform } = {}) {
  const entries = []
  const notes = []
  const androidDir = String(env.DSH_TAVERN_SYNC_LOG_DIR || '').trim()
  const isAndroid = Boolean(androidDir) || platform === 'android'
  let candidates = []
  if (isAndroid) {
    if (!androidDir) notes.push('安卓端未提供同步日志目录，未包含手机端同步日志。')
    else candidates = await androidCandidates(androidDir)
  } else {
    candidates = pcCandidates(env)
  }

  let budget = SYNC_EXPORT_BUDGET - README_MARGIN
  const included = []
  for (const candidate of candidates) {
    if (budget <= 0) break
    const result = await readTailText(candidate.file, Math.min(candidate.cap, budget))
    if (!result) continue
    if (result.error) {
      notes.push('无法读取 ' + candidate.path + '。')
      continue
    }
    if (!result.text.trim()) continue
    const bytes = Buffer.byteLength(result.text)
    entries.push({ path: candidate.path, content: redactSyncText(result.text) })
    included.push(candidate.path + (result.truncated ? '（只保留末尾）' : ''))
    budget -= bytes
  }

  const readme = [
    '云端存档同步诊断记录（随「导出日志」附带；仅由使用者手动导出）。',
    '只包含这台设备上云端存档任务的历史记录与同步日志，不包含访问令牌、服务器地址、酒馆存档内容或本机备份。',
    '日志中的服务器地址、电脑用户名与应用目录已做遮蔽；分享前仍请按私人材料保管。',
    '单个文件较大时只保留末尾，同步部分合计不超过约 1 MB。',
  ]
  if (!included.length) readme.push('这台设备上暂无可导出的云端存档同步记录（可能尚未使用过云端存档，或日志已被清理）。')
  else readme.push('包含：', ...included.map(name => '  - ' + name))
  for (const note of notes) readme.push('说明：' + note)
  entries.push({ path: 'sync/README.txt', content: readme.join('\n') + '\n' })
  notes.push('sync/ 目录包含当前设备的云端存档同步任务记录与日志（不含令牌、服务器地址与存档内容）；日志较大时只保留末尾，合计不超过约 1 MB。')
  return { entries, notes }
}
