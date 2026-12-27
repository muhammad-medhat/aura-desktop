import type { BackupApi } from '../../shared/backupApi'
declare global {
  interface Window {
    readonly auraBackup: BackupApi
  }
}
