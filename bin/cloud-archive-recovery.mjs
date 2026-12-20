import { promises as fs } from 'node:fs'
import { cloudArchivePaths } from './cloud-archive-state.mjs'

/**
 * Recover an interrupted cloud-archive apply before the CLI tavern server starts.
 * The restore engine writes its journal before moving any managed root, so this is
 * safe to call when no journal exists (returns recovered: false).
 */
export async function recoverCloudArchiveBeforeStart({ paths = cloudArchivePaths(), log = () => {} } = {}) {
  try {
    await fs.access(paths.journalFile)
  } catch (error) {
    if (error?.code === 'ENOENT') return { recovered: false, state: null }
    throw error
  }
  const { recoverInterruptedApply } = await import('../android/native/sync-engine/lib/restore.mjs')
  const result = await recoverInterruptedApply({ journalPath: paths.journalFile })
  if (result?.recovered) log(`恢复上次未完成的云端存档替换（${result.action || result.state || 'rollback'}）`)
  return result
}
