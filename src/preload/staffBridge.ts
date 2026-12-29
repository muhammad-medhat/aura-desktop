import { contextBridge, ipcRenderer } from 'electron'
import { canExposeBridge } from './canExposeBridge'
import { staffChannels, staffErrors } from '../shared/staff.ts'
import type { StaffBridge, StaffCommand, StaffResult } from '../shared/staff'

const failed = { ok: false, code: 'FAILED' } as const
async function request(command: StaffCommand, ...args: unknown[]): Promise<StaffResult> {
  try {
    const reply: StaffResult = await ipcRenderer.invoke(staffChannels[command], ...args)
    if (reply.ok === false) return staffErrors.includes(reply.code) ? { ok: false, code: reply.code } : failed
    if (reply.ok !== true || !Array.isArray(reply.users)) return failed
    const users = reply.users.map(({ id, username, displayName, role, active, mustChangePassword, lastLogin }) => {
      if (!Number.isSafeInteger(id) || id < 1 || typeof username !== 'string' ||
          typeof displayName !== 'string' || (role !== 'manager' && role !== 'cashier') ||
          typeof mustChangePassword !== 'boolean' || typeof active !== 'boolean' || (lastLogin !== null && typeof lastLogin !== 'string')) {
        throw Error('Invalid staff response')
      }
      return { id, username, displayName, role, active, mustChangePassword, lastLogin }
    })
    return { ok: true, users }
  } catch { return failed }
}

const bridge: StaffBridge = {
  list: () => request('list'),
  create: input => request('create',input),
  edit: input => request('edit',input),
  setActive: input => request('setActive',input),
  resetPassword: input => request('resetPassword',input)
}
if (canExposeBridge()) contextBridge.exposeInMainWorld('auraStaff', Object.freeze(bridge))
