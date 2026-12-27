# Aura POS 4.7.9

Extract into the project root. No existing source files are replaced. This step does not enable a restore button.

## Connect Electron

Open `src/main/index.ts`. Keep the existing imports for createBackupPaths and runMigrations. Add this import.

```ts
import { recoverBeforeStartup } from './backup/startupRecovery'
```

Find `app.whenReady().then(() => {`. Replace the lines from that line through the closing brace of the backup directory initialization catch block with the following. Keep the existing `let db: DatabaseSync` and everything below it. If you already have a single-instance lock, reuse it instead of acquiring another one.

```ts
app.whenReady().then(() => {
  if (!app.requestSingleInstanceLock()) {
    app.quit()
    return
  }

  try {
    const paths = createBackupPaths(app.getPath('userData'))
    paths.ensureDirectories()
    const recovery = recoverBeforeStartup(paths, runMigrations)
    if (!recovery.ok) {
      console.error('Recovery blocked startup', recovery.reason)
      dialog.showErrorBox(
        'Aura POS',
        'Database recovery requires attention. Keep all recovery files.\n' +
          'تعذّر التحقق من قاعدة البيانات. احتفظ بجميع ملفات الاسترداد.\n' +
          recovery.reason
      )
      app.quit()
      return
    }
    console.log('Startup recovery:', recovery.action)
    console.log('Backup storage initialized successfully')
  } catch (error) {
    console.error('Startup storage check failed', error)
    dialog.showErrorBox(
      'Aura POS',
      'Cannot check recovery storage.\nتعذّر فحص مجلد الاسترداد.'
    )
    app.quit()
    return
  }

  registerEditionIpc()
```

The next existing statements should declare the database variable, call initializeDatabase() and then runMigrations(db). Do not move database initialization above this guard. The recovery module only calls runMigrations on a temporary in-memory reference when there is a pending journal. Check that closeDatabase() on will-quit tolerates an unopened connection.

## Verify

Run from the project root.

```powershell
npm run typecheck
node --test tests/aura-startup-recovery.test.mjs
npm run dev
```

On ordinary startup expect `Startup recovery: clean`. Tests run with disposable databases. Never simulate failures by editing the live shop or its journal.

## Recovery decisions

- With no pending restore, allow a fresh installation or a regular SQLite file with a valid header. Normal startup does not run a full integrity scan. A missing shop with existing Aura backups or orphaned journals blocks first-run creation.
- During preparing, verify and keep the existing shop. A live original matching the recorded digest is retained even when a previous rollback ended before journal cleanup.
- After an unverified replacement, install a checked copy of the original when the live digest matches the candidate or the live file is absent. Never promote the candidate during rollback.
- After verification, retain the installed candidate only after checking the recorded digest, schema, integrity, foreign keys and active administrator. A missing installed file can be recovered from a verified original.
- Interrupted operations with unknown live contents, sidecars, invalid state, a different schema version or missing rollback evidence block startup. Safety backups are retained for separate manual recovery.
- Completed recovery moves the interrupted work folder and marker to recovery/archive/restore-<operationId>. The archive may contain sensitive copies and consumes space. No archive retention job runs in this step.
- Keep all other writers and maintenance scripts closed during recovery. The Electron lock coordinates cooperating app instances, not other tools. Successful process interruption tests do not guarantee durability under hardware or power failures.
