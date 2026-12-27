import { lstatSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { BackupSchedule, SchedulerResult } from '../../shared/backupSchedule'
import type { createBackupPaths } from './backupPaths'
import type { createBackupService } from './backupService'
import type { createBackupHistory } from './backupHistory'
import type { createBackupValidator } from './backupValidation'
import type { createBackupRetention } from './backupRetention'

type Edition = 'standard' | 'pro'
type Config = BackupSchedule & { since: number }
interface Options {
  db: DatabaseSync
  paths: ReturnType<typeof createBackupPaths>
  edition: Edition
  writer: ReturnType<typeof createBackupService>
  history: Pick<ReturnType<typeof createBackupHistory>, 'getHistory'>
  validator: ReturnType<typeof createBackupValidator>
  retention: ReturnType<typeof createBackupRetention>
  cleanup?: 'preview' | 'apply'
  now?: () => Date
  report?: (result: SchedulerResult) => void
}

const key = 'backup.schedule.v1'
const days = [0,1,2,3,4,5,6]
const defaults: BackupSchedule = { enabled:true, times:['20:00'], weekdays:days }
const clockPattern = /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/

function normalize(input: BackupSchedule): BackupSchedule {
  if (!input || typeof input !== 'object' || typeof input.enabled !== 'boolean' ||
      !Array.isArray(input.times) || !input.times.length || input.times.length > 24 ||
      !Array.isArray(input.weekdays) || !input.weekdays.length || input.weekdays.length > 7) {
    throw new Error('INVALID_SCHEDULE')
  }
  const times = [...input.times].sort()
  const weekdays = [...input.weekdays].sort((a,b) => a-b)
  if (times.some(t => typeof t !== 'string' || !clockPattern.test(t)) ||
      weekdays.some(d => !Number.isInteger(d) || d < 0 || d > 6) ||
      new Set(times).size !== times.length || new Set(weekdays).size !== weekdays.length) {
    throw new Error('INVALID_SCHEDULE')
  }
  return {enabled:input.enabled,times,weekdays}
}

function custom(schedule: BackupSchedule): boolean {
  return schedule.times.length !== 1 || schedule.weekdays.length !== 7
}

function midnight(now: Date): number {
  return new Date(now.getFullYear(),now.getMonth(),now.getDate()).getTime()
}

// Calendar arithmetic handles local time changes without assuming 24-hour days.
// Only the newest missed slot needs a snapshot. No historical sales are invented.
export function latestDue(schedule: BackupSchedule, now: Date, since: number): Date | null {
  if (!schedule.enabled) return null
  let latest = -Infinity
  for (let offset = 0; offset <= 7; offset++) {
    const day = new Date(now.getFullYear(),now.getMonth(),now.getDate()-offset,12)
    if (!schedule.weekdays.includes(day.getDay())) continue
    for (const time of schedule.times) {
      const instant = new Date(day.getFullYear(),day.getMonth(),day.getDate(),
        Number(time.slice(0,2)), Number(time.slice(3))).getTime()
      if (instant >= since && instant <= now.getTime()) latest = Math.max(latest, instant)
    }
  }
  return Number.isFinite(latest) ? new Date(latest) : null
}

function blocked(paths: Options['paths']): boolean {
  const recovery = dirname(paths.restoreState)
  for (const path of [recovery,paths.staging]) {
    const s = lstatSync(path)
    if (!s.isDirectory() || s.isSymbolicLink()) return true
  }
  if (lstatSync(join(recovery, 'upgrade-state.json'), { throwIfNoEntry: false })) return true
  return !!lstatSync(paths.restoreState,{throwIfNoEntry:false}) ||
    !!lstatSync(join(recovery,'retention.lock'),{throwIfNoEntry:false}) ||
    readdirSync(paths.staging).some(n => n.toLowerCase().startsWith('restore-'))
}

export function createBackupScheduler(options: Options) {
  const {db,paths,edition,writer,validator,history,retention} = options
  const now = options.now ?? (() => new Date())
  let timer: ReturnType<typeof setInterval> | undefined
  let active: Promise<SchedulerResult> | undefined
  let stopped = false
  let covered = -Infinity
  let retryAt = 0
  let previousClock = -Infinity
  let failures = 0

  function save(config: Config): void {
    db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(key,JSON.stringify(config))
  }

  function read(): Config | undefined {
    const row = db.prepare('SELECT value FROM settings WHERE key=?').get(key)
    if (!row) return undefined
    if (typeof row.value !== 'string') throw new Error('INVALID_SCHEDULE')
    const config = JSON.parse(row.value) as Config
    const validated = normalize(config)
    if (!Number.isSafeInteger(config.since) || config.since < 0 || config.since > 8640000000000000) {
      throw new Error('INVALID_SCHEDULE')
    }
    return { ...validated, since:config.since }
  }

  function getSchedule(): BackupSchedule {
    const saved = read()
    if (!saved) return normalize(defaults)
    // A downgrade preserves the saved Pro configuration and the disabled flag.
    if (edition !== 'pro' && custom(saved)) return normalize({...defaults,enabled:saved.enabled})
    return normalize(saved)
  }

  function configure(input: BackupSchedule): void {
    if (active || stopped || db.isTransaction || blocked(paths)) throw new Error('BUSY')
    const schedule = normalize(input)
    if (custom(schedule) && edition !== 'pro') throw new Error('FEATURE_UNAVAILABLE')
    const old = read()
    if (old && JSON.stringify(normalize(old)) === JSON.stringify(schedule)) return
    save({...schedule,since:midnight(now())})
    covered = -Infinity
    retryAt = failures = 0
  }

  async function afterBackup(id: string, due: Date): Promise<SchedulerResult> {
    const base = { status:'created' as const,id,dueAt:due.toISOString() }
    let eligible = 0
    const deferred = (): SchedulerResult => ({...base,cleanup:'deferred',eligible,removed:0})
    try {
      if (stopped || blocked(paths)) return deferred()
      const plan = await retention.preview()
      if (!plan.ok) return deferred()
      const selected = plan.data.entries.filter(e => e.action === 'remove')
      eligible = selected.length
      if (!eligible) return {...base,cleanup:'none',eligible,removed:0}
      if (selected.some(e => e.kind !== 'automatic' || e.id === id) ||
          !plan.data.entries.some(e => e.id === id && e.action === 'keep')) return deferred()
      if (options.cleanup !== 'apply') return {...base,cleanup:'preview',eligible,removed:0}
      if (stopped || blocked(paths)) return deferred()
      const applied = await retention.apply(plan.data.token)
      if (!applied.ok) return deferred()
      return {...base,cleanup:applied.data.stopped ? 'deferred' : 'applied',
        eligible,removed:applied.data.removedIds.length}
    } catch { return deferred() }
  }

  async function run(): Promise<SchedulerResult> {
    const clock = now()
    const ms = clock.getTime()
    if (!Number.isFinite(ms)) return {status:'failed',code:'INVALID_CLOCK'}
    if (ms < previousClock) retryAt = 0
    previousClock = ms
    if (ms < retryAt) return {status:'retry-later'}
    if (db.isTransaction) return {status:'busy'}
    if (blocked(paths)) return {status:'failed',code:'RECOVERY_REQUIRED'}
    if (!db.prepare("SELECT 1 FROM settings WHERE key='setup.admin_created' AND value='1'").get()) {
      return {status:'setup'}
    }
    let config: Config | undefined
    try { config = read() } catch { return {status:'failed',code:'INVALID_SCHEDULE'} }
    if (!config) {
      config = {...defaults,since:midnight(clock)}
      save(config)
    }
    if (!config.enabled) return {status:'disabled'}
    const effective = edition !== 'pro' && custom(config) ? defaults : config
    const due = latestDue(effective,clock,config.since)
    if (!due) return {status:'waiting'}
    if (due.getTime() <= covered) return {status:'covered'}

    // On restart look for a verified automatic snapshot, including one published
    // immediately before a crash. A manual or incomplete backup cannot cover a slot.
    const previous = await history.getHistory({kind:'automatic',status:'complete',
      from:due.toISOString(),to:clock.toISOString()})
    if (!previous.ok) return {status:'failed',code:previous.code}
    for (const row of previous.data) {
      if (stopped) return {status:'stopped'}
      if (row.status !== 'complete' || row.hasPartial || row.kind !== 'automatic') continue
      const check = await validator.validateBackup(row.id)
      if (check.ok && check.data.backup.kind === 'automatic' && check.data.backup.id === row.id &&
          check.data.backup.sha256 === row.metadata.sha256 && !check.data.requiresMigration) {
        covered = due.getTime()
        return {status:'covered'}
      }
      if (!check.ok && ['BUSY','INSUFFICIENT_SPACE','STORAGE_UNAVAILABLE','RECOVERY_REQUIRED'].includes(check.code)) {
        return {status:'failed',code:check.code}
      }
    }
    if (stopped) return {status:'stopped'}
    if (db.isTransaction || blocked(paths)) return {status:'busy'}
    const saved = await writer.createBackup({kind:'automatic'})
    if (!saved.ok) return {status:'failed',code:saved.code}
    const check = await validator.validateBackup(saved.data.id)
    if (!check.ok) return {status:'failed',code:check.code}
    if (check.data.backup.id !== saved.data.id || check.data.backup.kind !== 'automatic' ||
        check.data.backup.sha256 !== saved.data.sha256 || check.data.requiresMigration) {
      return {status:'failed',code:'INVALID_DATABASE'}
    }
    covered = due.getTime()
    return afterBackup(saved.data.id,due)
  }

  function checkNow(): Promise<SchedulerResult> {
    if (stopped) return Promise.resolve({status:'stopped'})
    if (active) return active
    active = run().catch((): SchedulerResult => ({status:'failed',code:'BACKUP_FAILED'}))
      .then(result => {
        if (result.status === 'failed') {
          retryAt = now().getTime() + Math.min(60,2 ** Math.min(failures++,6))*60000
        } else if (result.status !== 'retry-later') {
          failures = retryAt = 0
        }
        if (result.status === 'created' || result.status === 'failed') {
          try { options.report?.(result) } catch { /* reporting cannot invalidate a snapshot */ }
        }
        return result
      }).finally(() => { active = undefined })
    return active
  }

  function start(): void {
    if (stopped || timer) return
    timer = setInterval(() => { void checkNow() },60000)
    void checkNow()
  }

  async function stop(): Promise<void> {
    stopped = true
    if (timer) clearInterval(timer)
    timer = undefined
    await active
  }

  return {start,stop,checkNow,getSchedule,configure}
}
