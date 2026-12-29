# Aura POS startup recovery

## Electron startup order

The current implementation lives in `src/main/index.ts`. Keep the following order when making changes.

1. Acquire the single-instance lock and initialize backup storage.
2. Run `recoverBeforeStartup(paths, runMigrations)` before opening the shop. Stop on recovery errors. The recovery service uses the migration runner only for an in-memory reference.
3. Open SQLite, register the shutdown cleanup, then await `upgradeAtStartup(db)`. Stop if it fails or returns false.
4. Start the scheduler, then create the window.
5. Register edition, setup and backup IPC for that window before loading React. The edition handler requires the main window and expected page URL.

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
