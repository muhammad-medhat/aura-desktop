import { app, ipcMain } from 'electron'
import type { BrowserWindow } from 'electron'
import { createPolicy } from './editionPolicy'
import { allowedPage } from './setupHandlers'

export const access = createPolicy(app.isPackaged, process.env.AURA_PREVIEW_EDITION)

// Register before loading the renderer. Only the owning top-level page can read the edition.
export function registerEditionIpc(mainWindow: BrowserWindow, expectedPage: string): void {
  const owner = mainWindow.webContents
  const channel = 'aura:edition:info'
  ipcMain.handle(channel, (event) => {
    if (owner.isDestroyed() || event.sender !== owner) throw new Error('FORBIDDEN')
    const frame = event.senderFrame
    if (!frame || frame !== owner.mainFrame || !allowedPage(frame.url, expectedPage)) {
      throw new Error('FORBIDDEN')
    }
    return access.info
  })
  mainWindow.once('closed', () => ipcMain.removeHandler(channel))
  console.log('Aura POS edition:', access.info.edition)
}
