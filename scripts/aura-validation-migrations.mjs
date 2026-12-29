// Preserve the existing CLI API while sharing the application's exact migration SQL.
export {
  backupMigrations as migrations,
  CURRENT_SCHEMA_VERSION
} from '../src/main/database/migrate.ts'
