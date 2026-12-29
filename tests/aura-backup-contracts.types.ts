import type {
  BackupBridge, BackupMetadata, BackupRequest, CreateBackupResult,
  RestorePreviewResult, RestoreResult
} from '../src/shared/backup'
import type { createBackupPaths, BackupRequest as PathRequest } from '../src/main/backup/backupPaths'

type Accept<T> = (value: T) => void
declare const request: Accept<BackupRequest>
declare const result: Accept<CreateBackupResult>
declare const restore: Accept<RestoreResult>
declare const bridge: BackupBridge
declare const metadata: BackupMetadata
declare const preview: RestorePreviewResult
declare const shared: BackupRequest
declare const paths: ReturnType<typeof createBackupPaths>
declare const legacy: PathRequest

paths.newBackup(shared)
request(legacy)
request({ kind: 'manual' })
request({ kind: 'automatic' })
request({ kind: 'safety' })
request({ kind: 'upgrade', schemaVersion: metadata.schemaVersion })
result({ ok: true, data: metadata })
result({ ok: false, code: 'INSUFFICIENT_SPACE' })
if (preview.ok) {
  void bridge.restoreBackup({ backupId: preview.data.backup.id, confirmed: true })
}
restore({ ok: true, data: {
  backupId: 'a', safetyBackupId: 'b', status: 'staged', restartRequired: true
} })

// @ts-expect-error Upgrade backups require the previous schema version.
request({ kind: 'upgrade' })
// @ts-expect-error Unknown kinds cannot select a directory.
request({ kind: 'external' })
// @ts-expect-error Internal messages are not public error codes.
result({ ok: false, code: 'raw database error' })
// @ts-expect-error Successful creation must return metadata.
result({ ok: true })
// @ts-expect-error Restore needs explicit confirmation.
void bridge.restoreBackup({ backupId: 'a' })
// @ts-expect-error Main resolves the file from an ID.
void bridge.restoreBackup({ path: 'file.db', confirmed: true })
// @ts-expect-error Staging requires a safety backup.
restore({ ok: true, data: { backupId: 'a', status: 'staged', restartRequired: true } })
// @ts-expect-error A completed restore requires a completion timestamp.
restore({ ok: true, data: { backupId: 'a', safetyBackupId: 'b', status: 'completed' } })
// @ts-expect-error Renderer cannot initiate upgrade backups.
void bridge.createManualBackup({ kind: 'upgrade', schemaVersion: metadata.schemaVersion })
