import type { BackupKind, BackupMetadata, BackupResult } from './backup'

export type HistoryStatus = 'complete' | 'incomplete' | 'invalid'

export interface HistoryFilter {
  readonly kind?: BackupKind
  readonly status?: HistoryStatus
  readonly order?: 'newest' | 'oldest'
  // Inclusive UTC boundaries in Date.toISOString() format.
  readonly from?: string
  readonly to?: string
}

interface HistoryBase {
  readonly id: string
  readonly kind: BackupKind
  readonly createdAt: string | null
  readonly hasPartial: boolean
}

export type HistoryEntry = HistoryBase & (
  | { readonly status: 'complete'; readonly metadata: BackupMetadata }
  | { readonly status: 'incomplete'; readonly reason: 'PARTIAL_ONLY' | 'MISSING_DATABASE' | 'MISSING_METADATA' }
  | { readonly status: 'invalid'; readonly reason:
      'INVALID_METADATA' | 'UNSUPPORTED_FORMAT' | 'SIZE_MISMATCH' | 'DUPLICATE_ID' |
      'UNSAFE_FILE' | 'UNREADABLE' | 'INVALID_NAME' }
)

export type HistoryResult = BackupResult<readonly HistoryEntry[]>
