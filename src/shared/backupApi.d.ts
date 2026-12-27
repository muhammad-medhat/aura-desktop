import type { BackupBridge, BackupResult } from './backup'
import type { HistoryFilter, HistoryResult } from './backupHistory'
import type { BackupSchedule } from './backupSchedule'
import type { RetentionDecision } from './backupRetention'

export interface BackupApi extends BackupBridge {
  unlock(username: string, password: string): Promise<BackupResult<{ expiresAt: number }>>
  lock(): Promise<BackupResult<null>>
  getHistory(filter?: HistoryFilter): Promise<HistoryResult>
  getSchedule(): Promise<BackupResult<BackupSchedule>>
  setSchedule(value: BackupSchedule): Promise<BackupResult<BackupSchedule>>
  previewRetention(): Promise<BackupResult<{
    entries: readonly RetentionDecision[]
    removableDatabaseBytes: number
  }>>
}
