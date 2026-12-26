import type { DatabaseSync } from 'node:sqlite'
import type { createAdminRepository } from '../database/adminRepository.bbb'

type SetupCheck = Pick<ReturnType<typeof createAdminRepository>, 'canInitialize'>

export type StartupState =
  | { screen: 'setup' }
  | { screen: 'login' }
  | { screen: 'recovery'; reason: 'NO_ACTIVE_USERS' | 'ADMIN_ROLE_MISSING' }

// Main process only. Call after migrations with the repository for the same db.
// Never convert a database error into permission to create an administrator.
export function createFirstRunService(db: DatabaseSync, admins: SetupCheck) {
  function getStartupState(): StartupState {
    if (admins.canInitialize()) {
      const role = db.prepare("SELECT 1 FROM roles WHERE code = 'admin'").get()
      if (!role) return { screen: 'recovery', reason: 'ADMIN_ROLE_MISSING' }
      return { screen: 'setup' }
    }

    // An existing cashier or manager can still reach login without an active admin.
    // Authentication and authorization remain separate from screen selection.
    const active = db.prepare('SELECT 1 FROM users WHERE is_active = 1 LIMIT 1').get()
    if (active) return { screen: 'login' }
    return { screen: 'recovery', reason: 'NO_ACTIVE_USERS' }
  }

  return { getStartupState }
}
