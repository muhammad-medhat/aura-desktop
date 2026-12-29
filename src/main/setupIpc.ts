import { app, ipcMain } from 'electron'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import type { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createFirstRunService } from './services/firstRunService'
import { createAdminRepository } from './database/adminRepository'
import * as passwords from './services/passwordService'
import { allowedPage, createSetupHandlers } from './setupHandlers'

// One main window at a time. Call after migrations, before loading the page.
export function registerSetupIpc(mainWindow: BrowserWindow, db: DatabaseSync): void {
  const dev = !app.isPackaged && process.env.ELECTRON_RENDERER_URL
  const expected = dev || pathToFileURL(join(__dirname, '../renderer/index.html')).href
  const owner = mainWindow.webContents
  function trusted(event: IpcMainInvokeEvent): boolean {
    try {
      if (owner.isDestroyed() || event.sender !== owner) return false
      const frame = event.senderFrame
      return !!frame && !frame.detached && frame === owner.mainFrame &&
        allowedPage(frame.url, expected) && allowedPage(owner.getURL(), expected)
    } catch { return false }
  }
  const admins = createAdminRepository(db, passwords)
  const startup = createFirstRunService(db, admins)
  // Only the two public display names are needed before login.
  const handlers = createSetupHandlers(trusted, () => {
    const state = startup.getStartupState()
    if (state.screen !== 'login') return state
    const read = db.prepare('SELECT value FROM settings WHERE key = ?')
    function name(key: string): string {
      const value = read.get(key)?.value
      return typeof value === 'string' ? value.trim().slice(0, 150) : ''
    }
    return { screen: 'login', storeNameAr: name('store.name_ar'), storeNameEn: name('store.name_en') }
  }, admins)

  ipcMain.handle('aura:setup:state', handlers.getStartupState)
  ipcMain.handle('aura:setup:complete', handlers.completeSetup)
  mainWindow.once('closed', () => {
    ipcMain.removeHandler('aura:setup:state')
    ipcMain.removeHandler('aura:setup:complete')
  })
}
