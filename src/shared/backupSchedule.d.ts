// Local clock times in HH:mm format. Sunday = 0 through Saturday = 6.
export interface BackupSchedule {
  readonly enabled: boolean
  readonly times: readonly string[]
  readonly weekdays: readonly number[]
}

export type SchedulerResult =
  | { status: 'disabled' | 'setup' | 'waiting' | 'covered' | 'busy' | 'stopped' | 'retry-later' }
  | { status: 'failed'; code: string }
  | { status: 'created'; id: string; dueAt: string; cleanup: 'none' | 'preview' | 'applied' | 'deferred'
      eligible: number; removed: number }
