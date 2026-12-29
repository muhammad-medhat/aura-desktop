export const actions = ['login','logout','ended','lockManual','lockIdle','lockSystem','unlock',
  'password','create','edit','activate','deactivate','reset'] as const
export const outcomes = ['success','failure','blocked'] as const
export type Action = typeof actions[number]
export type Outcome = typeof outcomes[number]
export interface AuditFilter {
  action?: Action
  outcome?: Outcome
  search?: string
  before?: number
}
export interface AuditEntry {
  id: number
  createdAt: string
  action: Action
  outcome: Outcome
  actorId: number | null
  actor: string | null
  targetId: number | null
  target: string | null
  oldRole: 'manager' | 'cashier' | null
  newRole: 'manager' | 'cashier' | null
}
export type AuditResult = { ok: true; rows: AuditEntry[]; more: boolean } |
  { ok: false; code: 'FORBIDDEN' | 'INVALID' | 'FAILED' }
export interface AuditBridge { list(filter: AuditFilter): Promise<AuditResult> }
