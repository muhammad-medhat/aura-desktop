import type { BackupKind, BackupResult } from './backup'

export interface RetentionPolicy {
  readonly automatic: number
  readonly safety: number
  readonly upgrade: number
}

export interface RetentionDecision {
  readonly id: string
  readonly kind: BackupKind
  readonly createdAt: string | null
  readonly action: 'keep' | 'review' | 'remove'
  readonly reason: 'MANUAL' | 'WITHIN_LIMIT' | 'VERIFIED_KEEP' | 'OVER_LIMIT' |
    'INCOMPLETE' | 'INVALID' | 'PARTIAL' | 'VALIDATION_FAILED' | 'AMBIGUOUS'
  readonly databaseBytes: number
}

export interface RetentionPlan {
  readonly policy: RetentionPolicy
  readonly entries: readonly RetentionDecision[]
  readonly removableDatabaseBytes: number
  readonly token: string
}

export interface CleanupReport {
  readonly removedIds: readonly string[]
  readonly stopped: 'CHANGED' | 'RECOVERY_REQUIRED' | 'STORAGE_UNAVAILABLE' | null
}

export type RetentionPreviewResult = BackupResult<RetentionPlan>
export type CleanupResult = BackupResult<CleanupReport>
