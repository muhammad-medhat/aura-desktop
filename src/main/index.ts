import { app, shell, BrowserWindow, dialog, powerMonitor } from 'electron'
import type { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'

// Database
import { initializeDatabase, closeDatabase } from './database/connection'
import { runMigrations } from './database/migrate'

// Authentication and edition management
import { installSessionProtection } from './services/sessionProtection'
import { registerAuthIpc } from './authIpc'
import { createAuthService } from './services/authService'
import type { AuthService } from './services/authService'
import { createPermissionService } from './services/permissionService'
import { access, registerEditionIpc } from './editionIpc'

// Setup wizard
import { registerSetupIpc } from './setupIpc'
import { allowedPage } from './setupHandlers'

// Backup management
import { createBackupPaths } from './backup/backupPaths'
import { recoverBeforeStartup } from './backup/startupRecovery'
import { upgradeAtStartup } from './backup/upgradeAtStartup'
import { installBackupScheduler } from './backup/installBackupScheduler'
import { registerBackupIpc } from './backup/backupIpc'

// Electron requires the application-wide default before ready. Test launchers
// can import this entry later, so every window also sets sandbox explicitly.
if (!app.isReady()) app.enableSandbox()

// --------------------------------------------------
// Create application window
// --------------------------------------------------

function createWindow(db: DatabaseSync, auth: AuthService): void {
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
      sandbox: true,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      webviewTag: false,
      webSecurity: true,
      allowRunningInsecureContent: false
    }
  })

  const devUrl = is.dev && process.env['ELECTRON_RENDERER_URL']
  const htmlPath = join(__dirname, '../renderer/index.html')
  const expectedPage = devUrl || pathToFileURL(htmlPath).href

  registerEditionIpc(mainWindow, expectedPage)
  const permissions = createPermissionService(auth, access)
  registerAuthIpc(mainWindow, expectedPage, auth, permissions, db)

  // Register setup wizard IPC handlers.
  registerSetupIpc(mainWindow, db)

  // Register backup management IPC handlers.
  const revokeBackup = registerBackupIpc(mainWindow, db, () => {
    const state = auth.getStateForAuthorization()
    // Signed-out recovery still requires the independent administrator challenge.
    return state.status !== 'signedOut' && !permissions.can('backup.manage')
  })
  installSessionProtection(mainWindow, powerMonitor, auth, revokeBackup)

  console.log('Backup IPC registered')

  // Show the window when rendering is ready.
  mainWindow.on('ready-to-show', () => {
    mainWindow.show()
  })

  // Prevent navigation to untrusted pages.
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!allowedPage(url, expectedPage)) {
      event.preventDefault()
    }
  })

  // Open external HTTP and HTTPS links in the system browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url).catch(() => {
        console.error('Unable to open external link')
      })
    }

    return { action: 'deny' }
  })

  // Load the renderer.
  if (devUrl) {
    void mainWindow.loadURL(devUrl)
  } else {
    void mainWindow.loadFile(htmlPath)
  }
}

// --------------------------------------------------
// Application initialization
// --------------------------------------------------

async function startApplication(): Promise<void> {
  // ------------------------------------------------
  // 1. Initialize backup storage and recovery
  // ------------------------------------------------

  try {
    const paths = createBackupPaths(app.getPath('userData'))

    paths.ensureDirectories()

    console.log('Backup storage initialized successfully')

    const recovery = recoverBeforeStartup(paths, runMigrations)

    if (!recovery.ok) {
      console.error('Recovery blocked startup:', recovery.reason)

      dialog.showErrorBox(
        'Aura POS',
        'Database recovery requires attention.\n' +
          'Keep all recovery files.\n\n' +
          'تعذّر التحقق من قاعدة البيانات.\n' +
          'احتفظ بجميع ملفات الاسترداد.\n\n' +
          recovery.reason
      )

      app.quit()
      return
    }

    console.log('Startup recovery:', recovery.action)
  } catch (error) {
    console.error('Startup storage check failed:', error)

    dialog.showErrorBox(
      'Aura POS',
      'Cannot check recovery storage.\n\n' + 'تعذّر فحص مجلد الاسترداد.'
    )

    app.quit()
    return
  }

  // ------------------------------------------------
  // 2. Initialize database and protected upgrades
  // ------------------------------------------------

  let db: DatabaseSync

  try {
    db = initializeDatabase()

    // Close the database when the application exits.
    app.once('will-quit', () => {
      if (db.isOpen) {
        closeDatabase()
      }
    })

    // Create and verify a pre-upgrade backup when needed.
    if (!(await upgradeAtStartup(db))) {
      return
    }
  } catch (error) {
    console.error('Database initialization or protected upgrade failed:', error)

    dialog.showErrorBox(
      'Aura POS',
      'Database initialization or upgrade failed.\n' +
        'Keep the database and all backup files.\n\n' +
        'تعذّر تشغيل أو تحديث قاعدة البيانات.\n' +
        'احتفظ بقاعدة البيانات وجميع النسخ الاحتياطية.'
    )

    app.quit()
    return
  }

  // ------------------------------------------------
  // 3. Initialize automatic backup scheduler
  // ------------------------------------------------

  try {
    installBackupScheduler(db, {
      cleanup: 'preview'
    })
  } catch (error) {
    console.error('Automatic backup scheduler could not start:', error)

    dialog.showErrorBox(
      'Aura POS',
      'Automatic backups are unavailable.\n\n' + 'تعذّر تشغيل النسخ الاحتياطي التلقائي.'
    )
  }

  // ------------------------------------------------
  // 4. Configure Electron
  // ------------------------------------------------

  electronApp.setAppUserModelId('com.electron')

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  // ------------------------------------------------
  // 5. Create the main application window
  // ------------------------------------------------

  // Preserve throttling across window recreation. Closing the window revokes its session.
  const auth = createAuthService(db)
  app.once('will-quit', () => auth.dispose())
  createWindow(db, auth)

  // Recreate the window when activated on macOS.
  app.on('activate', () => {
    if (db.isOpen && BrowserWindow.getAllWindows().length === 0) {
      createWindow(db, auth)
    }
  })
}

// --------------------------------------------------
// Single-instance application protection
// --------------------------------------------------

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  // Focus the existing application window.
  app.on('second-instance', () => {
    const window = BrowserWindow.getAllWindows()[0]

    if (!window || window.isDestroyed()) {
      return
    }

    if (window.isMinimized()) {
      window.restore()
    }

    window.focus()
  })

  // Quit when all windows are closed, except on macOS.
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit()
    }
  })

  // Start the application when Electron is ready.
  void app
    .whenReady()
    .then(startApplication)
    .catch((error: unknown) => {
      console.error('Aura POS startup failed:', error)

      dialog.showErrorBox('Aura POS', 'Unable to start Aura POS.\n\n' + 'تعذّر تشغيل التطبيق.')

      app.quit()
    })
}
