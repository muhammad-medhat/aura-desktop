import { app, ipcMain } from 'electron'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import type { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createAdminRepository } from './database/adminRepository.bbb'
import { createFirstRunService } from './services/firstRunService'
import * as passwords from './services/passwordService'
import { allowedPage, createSetupHandlers } from './setupHandlers'

// One main window at a time. Call after migrations, before loading the page.
export function registerSetupIpc(mainWindow: BrowserWindow, db: DatabaseSync): void {
  const dev = !app.isPackaged && process.env.ELECTRON_RENDERER_URL
  const expected = dev || pathToFileURL(join(__dirname, '../renderer/index.html')).href
  const owner = mainWindow.webContents
  function trusted(event: IpcMainInvokeEvent): boolean {
    if (owner.isDestroyed() || event.sender !== owner) return false
    const frame = event.senderFrame
    return !!frame && frame === owner.mainFrame && allowedPage(frame.url, expected)
  }
  const admins = createAdminRepository(db, passwords)
  const startup = createFirstRunService(db, admins)
  const handlers = createSetupHandlers(trusted, startup.getStartupState, admins)

  ipcMain.handle('aura:setup:state', handlers.getStartupState)
  ipcMain.handle('aura:setup:complete', handlers.completeSetup)
  mainWindow.once('closed', () => {
    ipcMain.removeHandler('aura:setup:state')
    ipcMain.removeHandler('aura:setup:complete')
  })
}
