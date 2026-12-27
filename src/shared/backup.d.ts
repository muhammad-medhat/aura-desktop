// Shared declarations only. Validate external files and IPC payloads in main.
export type BackupRequest =
  | { kind: 'manual' | 'automatic' | 'safety' }
  | { kind: 'upgrade'; schemaVersion: number }

export type BackupKind = BackupRequest['kind']

// JSON sidecar for a completed snapshot. Times are ISO 8601 UTC strings.
// The ID is the UUID in the filename. Main resolves paths from trusted storage.
export interface BackupMetadata {
  readonly formatVersion: 1
  readonly application: 'aura-pos'
  readonly id: string
  readonly kind: BackupKind
  readonly createdAt: string
  readonly appVersion: string
  readonly schemaVersion: number
  readonly sizeBytes: number
  readonly sha256: string
}

export type BackupErrorCode =
  | 'FORBIDDEN'
  | 'BUSY'
  | 'CANCELLED'
  | 'INVALID_INPUT'
  | 'STORAGE_UNAVAILABLE'
  | 'INSUFFICIENT_SPACE'
  | 'BACKUP_NOT_FOUND'
  | 'BACKUP_FAILED'
  | 'INVALID_METADATA'
  | 'UNSUPPORTED_FORMAT'
  | 'CHECKSUM_MISMATCH'
  | 'INVALID_DATABASE'
  | 'INCOMPATIBLE_SCHEMA'
  | 'SAFETY_BACKUP_FAILED'
  | 'RESTORE_FAILED'
  | 'RECOVERY_REQUIRED'

// Translate codes in the renderer. Keep filesystem errors and stack traces in main.
export type BackupResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly code: BackupErrorCode }

export type CreateBackupResult = BackupResult<BackupMetadata>
export type ListBackupsResult = BackupResult<readonly BackupMetadata[]>

// Preview is informational. Main must revalidate the selection before replacing data.
export interface RestorePreview {
  readonly backup: BackupMetadata
  readonly currentSchemaVersion: number
  readonly requiresMigration: boolean
}

export interface RestoreRequest {
  readonly backupId: string
  readonly confirmed: true
}

// A staged restore still needs to run. Only report completion after verification.
export type RestoreInfo = {
  readonly backupId: string
  readonly safetyBackupId: string
} & (
  | { readonly status: 'staged'; readonly restartRequired: true }
  | { readonly status: 'completed'; readonly completedAt: string }
)

export type RestorePreviewResult = BackupResult<RestorePreview>
export type RestoreResult = BackupResult<RestoreInfo>

// Future preload API. Scheduled, safety and upgrade backups originate in main.
export interface BackupBridge {
  createManualBackup(): Promise<CreateBackupResult>
  listBackups(): Promise<ListBackupsResult>
  previewRestore(backupId: string): Promise<RestorePreviewResult>
  restoreBackup(request: RestoreRequest): Promise<RestoreResult>
}
