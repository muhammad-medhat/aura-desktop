// Development CLI and tests only. Load trusted project migrations, never backup content.
// Migration 1 is inline in migrate.ts. Reproduce its settings table here.
import { readdirSync } from 'node:fs'
const directory = new URL('../src/main/database/migrations/', import.meta.url)
const names = readdirSync(directory)
export const migrations = [{
  version: 1,
  sql: `CREATE TABLE settings (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL
      ) STRICT;`
}]
for (let version = 2; version <= 12; version++) {
  const prefix = String(version).padStart(3, '0') + '-'
  const files = names.filter(name => name.startsWith(prefix) && name.endsWith('.ts') && !name.includes('.bbb.'))
  if (files.length !== 1) throw new Error('Expected one migration file for version ' + version)
  const module = await import(new URL(files[0], directory))
  const entry = Object.values(module).find(m => m?.version === version && typeof m.sql === 'string')
  if (!entry) throw new Error('Missing migration export for version ' + version)
  migrations.push(entry)
}
