import type { DatabaseSync } from 'node:sqlite'
export interface InitialStore {
  nameAr: string
  nameEn: string
  phone: string
  address: string
  taxNumber: string
  currency: string
}

export interface NewAdministrator {
  username: string
  displayName: string
  password: string
}

export interface Administrator {
  id: number
  username: string
  displayName: string
}

type PasswordService = Pick<typeof import('../services/passwordService'), 'hashPassword'>

function cleanName(value: string): string {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(value)) {
    throw new Error('INVALID_ACCOUNT_NAME')
  }
  const name = value.trim()
  if (!name || name.length > 100) throw new Error('INVALID_ACCOUNT_NAME')
  return name
}

// Main process only. Inject the trusted password service at startup, never via IPC.
export function createAdminRepository(db: DatabaseSync, passwords: PasswordService) {
  function canInitialize(): boolean {
    // Disabled and non-admin accounts also close first-run setup.
    // Retain the marker even if a later operation removes every user.
    return !db
      .prepare(
        `
      SELECT 1 WHERE EXISTS (SELECT 1 FROM users)
         OR EXISTS (SELECT 1 FROM settings WHERE key = 'setup.admin_created')
    `
      )
      .get()
  }

  function findActiveByUsername(username: string): Administrator | null {
    const row = db
      .prepare(
        `
      SELECT u.id, u.username, u.display_name
      FROM users u JOIN roles r ON r.id = u.role_id
      WHERE u.username = ? AND u.is_active = 1 AND r.code = 'admin'
    `
      )
      .get(cleanName(username))
    if (!row) return null
    if (
      typeof row.id !== 'number' ||
      typeof row.username !== 'string' ||
      typeof row.display_name !== 'string'
    )
      throw new Error('INVALID_ADMIN_RECORD')
    return { id: row.id, username: row.username, displayName: row.display_name }
  }

  // async function createFirstAdmin(input: NewAdministrator, store?: InitialStore): Promise<Administrator> {
  async function createFirstAdmin(
    input: NewAdministrator,
    store?: InitialStore
  ): Promise<Administrator> {
    if (!canInitialize()) throw new Error('SETUP_ALREADY_COMPLETED')
    const username = cleanName(input.username)
    const displayName = cleanName(input.displayName)
    const password = input.password
    if (
      typeof password !== 'string' ||
      password.length > 1024 ||
      !password.trim() ||
      Array.from(password).length < 15
    ) {
      throw new Error('INVALID_ADMIN_PASSWORD')
    }
    // Hash before acquiring the write lock. Never await inside this transaction.
    const hash = await passwords.hashPassword(password)
    if (!hash || hash === password) throw new Error('PASSWORD_HASH_FAILED')

    db.exec('BEGIN IMMEDIATE')
    try {
      if (!canInitialize()) throw new Error('SETUP_ALREADY_COMPLETED')
      const inserted = db
        .prepare(
          `
        INSERT INTO users (role_id, username, display_name, password_hash)
        SELECT id, ?, ?, ? FROM roles WHERE code = 'admin'
      `
        )
        .run(username, displayName, hash)
      if (inserted.changes !== 1) throw new Error('ADMIN_ROLE_MISSING')
      // These fixed keys are the only store preferences allowed during setup.
      if (store) {
        const save = db.prepare(`
          INSERT INTO settings (key, value) VALUES (?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value
        `)
        save.run('store.name_ar', store.nameAr)
        save.run('store.name_en', store.nameEn)
        save.run('store.phone', store.phone)
        save.run('store.address', store.address)
        save.run('store.tax_number', store.taxNumber)
        save.run('currency.code', store.currency)
        save.run('currency.decimal_places', '2')
      }
      db.prepare("INSERT INTO settings (key, value) VALUES ('setup.admin_created', '1')").run()
      const admin = findActiveByUsername(username)
      if (!admin) throw new Error('ADMIN_CREATION_FAILED')
      db.exec('COMMIT')
      return admin
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }

  // Profile lookup alone does not authenticate a user.
  return { canInitialize, createFirstAdmin, findActiveByUsername }
}
