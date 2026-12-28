import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

// Commit a new entry for each new migration. Never refresh an older entry.
// The runtime SQL includes inline migration 001 and data-only seed migrations.
export function fingerprint({ version, name, sql }) {
  const text = JSON.stringify([version, name, sql.replace(/\r\n?/g, '\n')])
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function readHistory() {
  return JSON.parse(readFileSync(new URL('./migration-history.json', import.meta.url), 'utf8'))
}

export function checkHistory(migrations, history = readHistory()) {
  if (!Array.isArray(history) || history.length === 0) throw Error('Missing migration history')
  for (const [i, digest] of history.entries()) {
    const migration = migrations[i]
    if (migration?.version !== i + 1 || fingerprint(migration) !== digest) {
      throw Error('Migration ' + (i + 1) + ' changed or disappeared. Restore it and append a new migration.')
    }
  }
  if (migrations.length > history.length) {
    const pending = migrations.slice(history.length).map(fingerprint)
    throw Error('Review the new migrations, then append these hashes to scripts/migration-history.json in order:\n' +
      pending.map(hash => JSON.stringify(hash)).join(',\n'))
  }
}
