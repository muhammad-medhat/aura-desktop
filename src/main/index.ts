import { app, shell, BrowserWindow, ipcMain, dialog } from 'electron'
import type { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'

import { initializeDatabase, closeDatabase } from './database/connection'
import { runMigrations } from './database/migrate'
import { registerEditionIpc } from './editionIpc'
import { registerSetupIpc } from './setupIpc'
import { allowedPage } from './setupHandlers'
import { createBackupPaths } from './backup/backupPaths'

function createWindow(db: DatabaseSync): void {
  const mainWindow = new BrowserWindow({
    title: 'Aura POS',
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    center: true,
    resizable: true,
    maximizable: true,
    backgroundColor: '#f5f7fa',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })

  // setupIpc removes its handlers when this window closes.
  registerSetupIpc(mainWindow, db)

  mainWindow.on('ready-to-show', () => {
    mainWindow.show()
  })

  const devUrl = is.dev && process.env['ELECTRON_RENDERER_URL']
  const htmlPath = join(__dirname, '../renderer/index.html')
  const expectedPage = devUrl || pathToFileURL(htmlPath).href

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!allowedPage(url, expectedPage)) event.preventDefault()
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url).catch(() => console.error('Unable to open external link'))
    }
    return { action: 'deny' }
  })

  if (devUrl) {
    void mainWindow.loadURL(devUrl)
  } else {
    void mainWindow.loadFile(htmlPath)
  }
}

app.whenReady().then(() => {
  registerEditionIpc()

  // Initialize backup and recovery directories.
  try {
    const backupPaths = createBackupPaths(app.getPath('userData'))

    backupPaths.ensureDirectories()

    console.log('Backup storage initialized successfully')
    console.log('Manual backups:', backupPaths.directories.manual)
    console.log('Automatic backups:', backupPaths.directories.automatic)
    console.log('Safety backups:', backupPaths.directories.safety)
    console.log('Upgrade backups:', backupPaths.directories.upgrade)
    console.log('Recovery staging:', backupPaths.staging)
  } catch (error) {
    console.warn('Backup storage initialization failed:', error)
  }

  // Share one migrated connection across the initial window and later reopenings.
  let db: DatabaseSync
  try {
    db = initializeDatabase()
    runMigrations(db)
  } catch (error) {
    console.error('Database initialization failed:', error)
    dialog.showErrorBox(
      'Database Error',
      'Unable to initialize or upgrade the application database.'
    )
    app.quit()
    return
  }

  electronApp.setAppUserModelId('com.electron')

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  ipcMain.on('ping', () => console.log('pong'))

  createWindow(db)

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow(db)
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('will-quit', () => {
  closeDatabase()
})
