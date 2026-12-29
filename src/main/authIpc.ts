import type { DatabaseSync } from 'node:sqlite'
import { readAudit } from './services/securityAudit.ts'
import { createStaffService } from './services/staffService.ts'
import { staffChannels } from '../shared/staff.ts'
import type { StaffCommand } from '../shared/staff'
import { ipcMain } from 'electron'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { authChannels } from '../shared/authIpc.ts'
import { allowedPage } from './setupHandlers.ts'
import { createAuthHandlers } from './authHandlers.ts'
import type { AuthCommand } from './authHandlers'
import type { AuthService } from './services/authService'
import type { PermissionService } from './services/permissionService'

const commands: readonly AuthCommand[] = [
  'changePassword', 'login', 'logout', 'getSession', 'lock', 'unlock', 'getPermissions'
]

// Register before the first load. One main window owns the channels at a time.
export function registerAuthIpc(
  window: BrowserWindow,
  expectedPage: string,
  auth: AuthService,
  permissions: PermissionService,
  db: DatabaseSync
): () => void {
  const owner = window.webContents
  const handle = createAuthHandlers(auth, permissions)
  const installed: string[] = []
  let generation = 0
  let active = false
  let closed = false
  let unsubscribe: (() => void) | undefined

  function currentFrame() {
    try {
      if (closed || !active || owner.isDestroyed()) return null
      const frame = owner.mainFrame
      return !frame.detached && allowedPage(frame.url, expectedPage) &&
        allowedPage(owner.getURL(), expectedPage) ? frame : null
    } catch {
      return null
    }
  }

  function trusted(event: IpcMainInvokeEvent, epoch: number): boolean {
    try {
      const frame = currentFrame()
      return epoch === generation && frame !== null &&
        event.sender === owner && event.senderFrame === frame
    } catch {
      return false
    }
  }

  function revoke(): void {
    active = false
    generation++
    auth.invalidate()
  }

  function navigating(details: {isMainFrame: boolean; isSameDocument: boolean; url: string}): void {
    if (!details.isMainFrame) return
    if (details.isSameDocument && allowedPage(details.url, expectedPage)) return
    revoke()
  }

  function committed(): void {
    active = !closed
    if (!currentFrame()) revoke()
  }

  function detach(): void {
    if (closed) return
    closed = true
    unsubscribe?.()
    owner.off('did-start-navigation', navigating)
    owner.off('did-navigate', committed)
    owner.off('render-process-gone', revoke)
    owner.off('destroyed', detach)
    window.off('closed', detach)
    for (const channel of installed) ipcMain.removeHandler(channel)
    if (unsubscribe) revoke()
  }

  try {
    for (const command of commands) {
      const channel = authChannels[command]
      ipcMain.handle(channel, (event, ...args: unknown[]) => {
        const epoch = generation
        return handle(() => trusted(event, epoch), command, args)
      })
      installed.push(channel)
    }

    ipcMain.handle('aura:audit:list', (event, ...args: unknown[]) => {
      const epoch = generation
      return readAudit(db, permissions, () => trusted(event,epoch), args)
    })
    installed.push('aura:audit:list')
    const staff = createStaffService(db, auth, permissions)
    for (const command of Object.keys(staffChannels) as StaffCommand[]) {
      const channel = staffChannels[command]
      ipcMain.handle(channel, (event, ...args: unknown[]) => {
        const epoch = generation
        return staff(() => trusted(event, epoch), command, args)
      })
      installed.push(channel)
    }

    unsubscribe = auth.onSessionChanged(state => {
      const frame = currentFrame()
      if (!frame) return
      try {
        frame.send(authChannels.sessionChanged, state)
      } catch {
        // A frame may disappear between the check and delivery.
        revoke()
      }
    })

    owner.on('did-start-navigation', navigating)
    owner.on('did-navigate', committed)
    owner.on('render-process-gone', revoke)
    owner.once('destroyed', detach)
    window.once('closed', detach)
    return detach
  } catch (error) {
    detach()
    throw error
  }
}
