import { CURRENT_SCHEMA_VERSION as currentSchema } from '../scripts/aura-validation-migrations.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createBackupPaths } from '../src/main/backup/backupPaths.ts'

function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(), 'aura-paths-'))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const root = join(temp, 'متجر Aura')
  return { temp, root, paths: createBackupPaths(root) }
}

test('creates the directory tree without creating any files', (t) => {
  const { root, paths } = fixture(t)
  paths.ensureDirectories()
  assert.deepEqual(readdirSync(root).sort(), ['backups', 'logs', 'recovery'])
  assert.deepEqual(readdirSync(join(root, 'backups')).sort(), ['automatic', 'manual', 'safety', 'upgrades'])
  assert.deepEqual(readdirSync(join(root, 'recovery')).sort(), ['staging', 'validation'])
  assert.equal(paths.restoreState, join(root, 'recovery', 'restore-state.json'))
  assert.equal(paths.backupLog, join(root, 'logs', 'backup.log'))
  for (const dir of [...Object.values(paths.directories), paths.staging, paths.validation, dirname(paths.backupLog)]) {
    assert.deepEqual(readdirSync(dir), [])
  }
})

test('repeated initialization preserves existing backups and recovery state', (t) => {
  const { paths } = fixture(t)
  paths.ensureDirectories()
  for (const path of [paths.restoreState, join(paths.directories.manual, 'old.db')]) {
    writeFileSync(path, 'keep')
    paths.ensureDirectories()
    assert.equal(readFileSync(path, 'utf8'), 'keep')
  }
})

test('routes all kinds and pairs UTC filenames without writing files', (t) => {
  const { paths, temp } = fixture(t)
  const time = new Date('2026-12-27T16:30:25+02:00')
  for (const [kind, label] of [['manual','manual'], ['automatic','auto'], ['safety','safety'], ['upgrade','upgrade-v' + currentSchema]]) {
    const files = paths.newBackup({ kind, schemaVersion: currentSchema }, time)
    assert.equal(dirname(files.database), paths.directories[kind])
    assert.ok(basename(files.database).startsWith('aura-pos-' + label + '-20261227-143025Z-'))
    assert.equal(files.metadata, files.database.slice(0, -3) + '.json')
    assert.equal(files.partialDatabase, files.database + '.partial')
    assert.equal(files.partialMetadata, files.metadata + '.partial')
  }
  assert.deepEqual(readdirSync(temp), [])
})

test('same instant generates distinct backup names', (t) => {
  const { paths } = fixture(t)
  const now = new Date()
  const names = Array.from({ length: 100 }, () => paths.newBackup({ kind: 'manual' }, now).database)
  assert.equal(new Set(names).size, names.length)
})

test('rejects relative roots, invalid kinds and invalid upgrade versions', (t) => {
  const { paths } = fixture(t)
  assert.throws(() => createBackupPaths('../data'), /INVALID_USER_DATA_PATH/)
  for (const kind of ['../database', 'constructor', '__proto__']) {
    assert.throws(() => paths.newBackup({ kind }), /INVALID_BACKUP_KIND/)
  }
  for (const schemaVersion of [undefined, 0, -1, 1.5, '12', '../']) {
    assert.throws(() => paths.newBackup({ kind: 'upgrade', schemaVersion }), /INVALID_SCHEMA_VERSION/)
  }
})

test('preserves a file blocking directory creation', (t) => {
  const { root, paths } = fixture(t)
  mkdirSync(root)
  const file = join(root, 'backups')
  writeFileSync(file, 'keep')
  assert.throws(paths.ensureDirectories, /UNSAFE_BACKUP_DIRECTORY/)
  assert.equal(readFileSync(file, 'utf8'), 'keep')
})

test('rejects linked backup directories before creating children', (t) => {
  const { root, paths, temp } = fixture(t)
  mkdirSync(root)
  const outside = join(temp, 'outside')
  mkdirSync(outside)
  symlinkSync(outside, join(root, 'backups'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(paths.ensureDirectories, /UNSAFE_BACKUP_DIRECTORY/)
  assert.deepEqual(readdirSync(outside), [])
})
