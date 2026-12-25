import { app } from 'electron'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

let database: DatabaseSync | null = null

/**
 * Return the database directory path.
 */
export function getDatabaseDirectory(): string {
  return join(app.getPath('userData'), 'database')
}

/**
 * Return the database file path.
 */
export function getDatabasePath(): string {
  return join(getDatabaseDirectory(), 'aura-pos.db')
}

/**
 * Initialize the SQLite database connection.
 */
export function initializeDatabase(): DatabaseSync {
  if (database) {
    return database
  }

  const databaseDirectory = getDatabaseDirectory()
  const databasePath = getDatabasePath()

  // Create the database directory if it does not exist.
  mkdirSync(databaseDirectory, { recursive: true })

  // Open or create the database.
  const connection = new DatabaseSync(databasePath)

  try {
    // Enable foreign key constraints.
    connection.exec('PRAGMA foreign_keys = ON')

    // Configure locking timeout.
    connection.exec('PRAGMA busy_timeout = 5000')

    // Enable Write-Ahead Logging.
    connection.exec('PRAGMA journal_mode = WAL')

    // Prioritize transaction durability.
    connection.exec('PRAGMA synchronous = FULL')

    database = connection

    if (!app.isPackaged) {
      console.log('Database connected successfully')
      console.log('Database path:', databasePath)
    }

    return database
  } catch (error) {
    connection.close()
    throw error
  }
}

/**
 * Return the active database connection.
 */
export function getDatabase(): DatabaseSync {
  if (!database) {
    throw new Error('Database has not been initialized')
  }

  return database
}

/**
 * Close the database connection.
 */
export function closeDatabase(): void {
  if (database) {
    database.close()
    database = null

    if (!app.isPackaged) {
      console.log('Database connection closed')
    }
  }
}
