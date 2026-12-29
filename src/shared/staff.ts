export const staffChannels = Object.freeze({
  list: 'aura:staff:list',
  create: 'aura:staff:create',
  edit: 'aura:staff:edit',
  setActive: 'aura:staff:active',
  resetPassword: 'aura:staff:password'
})
export type StaffCommand = keyof typeof staffChannels
export interface StaffProfile {
  username: string
  displayName: string
  role: 'manager' | 'cashier'
}
export interface Staff extends StaffProfile {
  id: number
  active: boolean
  mustChangePassword: boolean
  lastLogin: string | null
}
export const staffErrors = ['FORBIDDEN', 'INVALID', 'WEAK', 'DUPLICATE', 'STALE', 'BUSY', 'FAILED'] as const
export type StaffError = typeof staffErrors[number]
export type StaffResult = { ok: true; users: Staff[] } | { ok: false; code: StaffError }
export interface StaffBridge {
  list(): Promise<StaffResult>
  create(input: StaffProfile & { password: string }): Promise<StaffResult>
  edit(input: StaffProfile & { id: number }): Promise<StaffResult>
  setActive(input: { id: number; active: boolean }): Promise<StaffResult>
  resetPassword(input: { id: number; password: string }): Promise<StaffResult>
}
