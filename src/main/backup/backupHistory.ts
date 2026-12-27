import { lstat, open, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { BackupKind, ListBackupsResult } from '../../shared/backup'
import type { HistoryEntry, HistoryFilter, HistoryResult } from '../../shared/backupHistory'
import type { createBackupPaths } from './backupPaths'
import type { parseMetadata } from './backupValidation'

type Paths = ReturnType<typeof createBackupPaths>
type Parser = typeof parseMetadata
const kinds: BackupKind[] = ['manual', 'automatic', 'safety', 'upgrade']
const labels = { manual: 'manual', automatic: 'auto', safety: 'safety', upgrade: 'upgrade-v' }
const pattern = /^(aura-pos-(manual|auto|safety|upgrade-v[1-9]\d*)-(\d{8}-\d{6}Z)-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}))\.(db|json)(\.partial)?$/
const dbSuffix = /-([0-9a-f-]{36})\.db$/

function iso(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value
}

function valid(filter: HistoryFilter): boolean {
  return !!filter && typeof filter === 'object' && !Array.isArray(filter) &&
    Object.keys(filter).every(k => ['kind', 'status', 'order', 'from', 'to'].includes(k)) &&
    (filter.kind === undefined || kinds.includes(filter.kind)) &&
    (filter.status === undefined || ['complete', 'incomplete', 'invalid'].includes(filter.status)) &&
    (filter.order === undefined || ['oldest', 'newest'].includes(filter.order)) &&
    (filter.from === undefined || iso(filter.from)) && (filter.to === undefined || iso(filter.to)) &&
    (!filter.from || !filter.to || filter.from <= filter.to)
}

interface Group {
  kind: BackupKind
  id: string
  stem: string
  createdAt: string | null
  hasPartial: boolean
  unsafe: boolean
  wrongKind: boolean
  db: boolean
  json: boolean
}

async function checkDir(path: string): Promise<void> {
  const info = await lstat(path)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('UNSAFE_DIRECTORY')
}

async function discover(paths: Paths) {
  const groups = new Map<string, Group>()
  const dbCounts = new Map<string, number>()
  await checkDir(dirname(paths.directories.manual))
  for (const kind of kinds) {
    const dir = paths.directories[kind]
    await checkDir(dir)
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      // The restore validator counts all matching database suffixes, even renamed files.
      const suffix = dbSuffix.exec(entry.name)?.[1]
      if (suffix) dbCounts.set(suffix, (dbCounts.get(suffix) ?? 0) + 1)
      const match = pattern.exec(entry.name)
      if (!match) continue
      const stem = match[1]!
      const label = match[2]!
      const stamp = match[3]!.replace(/^(....)(..)(..)-(..)(..)(..)Z$/, '$1-$2-$3T$4:$5:$6.000Z')
      const key = kind + '/' + stem
      const group: Group = groups.get(key) ?? {
        kind, id: match[4]!, stem, createdAt: iso(stamp) ? stamp : null,
        wrongKind: kind === 'upgrade' ? !label.startsWith(labels.upgrade) : label !== labels[kind],
        unsafe: false, hasPartial: false, db: false, json: false
      }
      if (!entry.isFile() || entry.isSymbolicLink()) group.unsafe = true
      if (match[6]) group.hasPartial = true
      else if (match[5] === 'db') group.db = true
      else group.json = true
      groups.set(key, group)
    }
  }
  return { groups, dbCounts }
}

async function describe(paths: Paths, g: Group, duplicate: boolean, parse: Parser): Promise<HistoryEntry> {
  const { id, kind, createdAt, hasPartial } = g
  const base = { id, kind, createdAt, hasPartial }
  const invalid = (reason: Extract<HistoryEntry, { status: 'invalid' }>['reason']): HistoryEntry =>
    ({ ...base, status: 'invalid', reason })
  if (g.unsafe) return invalid('UNSAFE_FILE')
  if (g.wrongKind || !createdAt) return invalid('INVALID_NAME')
  if (duplicate) return invalid('DUPLICATE_ID')
  if (!g.db || !g.json) {
    const reason = g.db ? 'MISSING_METADATA' : g.json ? 'MISSING_DATABASE' : 'PARTIAL_ONLY'
    return { ...base, status: 'incomplete', reason }
  }
  const stem = join(paths.directories[kind], g.stem)
  try {
    const db = await lstat(stem + '.db')
    const json = await lstat(stem + '.json')
    if (!db.isFile() || !json.isFile()) return invalid('UNSAFE_FILE')
    if (json.size > 16384) return invalid('INVALID_METADATA')
    const handle = await open(stem + '.json', 'r')
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.dev !== json.dev || info.ino !== json.ino) return invalid('UNSAFE_FILE')
      const buffer = Buffer.alloc(16385)
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
      if (bytesRead !== json.size) return invalid('UNREADABLE')
      const metadata = parse(buffer.subarray(0, bytesRead), id, kind, g.stem + '.db')
      if (db.size !== metadata.sizeBytes) return invalid('SIZE_MISMATCH')
      return { ...base, createdAt: metadata.createdAt, status: 'complete', metadata }
    } finally {
      await handle.close()
    }
  } catch (error) {
    const code = (error as { validationCode?: string })?.validationCode
    return invalid(code === 'INVALID_METADATA' || code === 'UNSUPPORTED_FORMAT' ? code : 'UNREADABLE')
  }
}

// Read-only catalog. Always run full validation separately before restore.
export function createBackupHistory(paths: Paths, parse: Parser) {
  async function getHistory(filter: HistoryFilter = {}): Promise<HistoryResult> {
    if (!valid(filter)) return { ok: false, code: 'INVALID_INPUT' }
    const { kind, status, order, from, to } = filter
    try {
      const { groups, dbCounts } = await discover(paths)
      const rows: HistoryEntry[] = []
      for (const g of groups.values()) {
        if (kind && kind !== g.kind) continue
        const row = await describe(paths, g, (dbCounts.get(g.id) ?? 0) > 1, parse)
        if (status && status !== row.status) continue
        if (from && (!row.createdAt || row.createdAt < from)) continue
        if (to && (!row.createdAt || row.createdAt > to)) continue
        rows.push(row)
      }
      rows.sort((a, b) => {
        if (a.createdAt !== b.createdAt) {
          if (!a.createdAt) return 1
          if (!b.createdAt) return -1
          return (a.createdAt < b.createdAt ? -1 : 1) * (order === 'oldest' ? 1 : -1)
        }
        return a.id.localeCompare(b.id) || a.kind.localeCompare(b.kind)
      })
      return { ok: true, data: rows }
    } catch {
      return { ok: false, code: 'STORAGE_UNAVAILABLE' }
    }
  }

  // Preserve the existing BackupBridge.listBackups contract.
  async function listBackups(): Promise<ListBackupsResult> {
    const result = await getHistory({ status: 'complete' })
    if (!result.ok) return result
    return { ok: true, data: result.data.flatMap(row => row.status === 'complete' ? [row.metadata] : []) }
  }
  return { getHistory, listBackups }
}
