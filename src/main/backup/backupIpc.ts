import { app, dialog, ipcMain } from 'electron'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import type { DatabaseSync } from 'node:sqlite'
import { createHash, randomBytes } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { isDeepStrictEqual } from 'node:util'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { BackupMetadata, BackupResult, RestoreResult } from '../../shared/backup'
import type { BackupSchedule } from '../../shared/backupSchedule'
import { access } from '../editionIpc'
import { allowedPage } from '../setupHandlers'
import { verifyPassword } from '../services/passwordService'
import { backupMigrations } from '../database/migrate'
import { closeDatabase } from '../database/connection'
import { createBackupPaths } from './backupPaths'
import { createBackupService } from './backupService'
import { createBackupValidator, parseMetadata } from './backupValidation'
import { createBackupHistory } from './backupHistory'
import { createBackupRetention } from './backupRetention'
import { createBackupRestoreService } from './backupRestore'
import { backupScheduler } from './installBackupScheduler'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const commands = ['unlock','lock','list','history','create','preview','restore','schedule','configure','retention'] as const
type Command = typeof commands[number]
type Event = IpcMainInvokeEvent
type Reply = BackupResult<unknown>
const denied = {ok:false,code:'FORBIDDEN'} as const
const invalid = {ok:false,code:'INVALID_INPUT'} as const
const busy = {ok:false,code:'BUSY'} as const
const ttl = 5 * 60_000
const dummyHash = 'scrypt$v1$32768$8$3$' + randomBytes(16).toString('hex') + '$' + randomBytes(32).toString('hex')
let failures = 0
let retryAfter = 0
let working = false
let offline = false

function record(value: unknown): value is Record<string,unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
}
function exact(value: unknown, names: string[]): value is Record<string,unknown> {
  return record(value) && Object.keys(value).length === names.length &&
    names.every(name => Object.hasOwn(value,name))
}
function validId(value: unknown): value is string {
  return typeof value === 'string' && uuid.test(value)
}
function fingerprint(hash: string): string {
  return createHash('sha256').update(hash).digest('hex')
}

// One owner window, one short-lived authorization. No privileges live in React.
export function registerBackupIpc(window: BrowserWindow, db: DatabaseSync, restricted = () => false): () => void {
  const owner = window.webContents
  const expected = (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) ||
    pathToFileURL(join(__dirname,'../renderer/index.html')).href
  const paths = createBackupPaths(app.getPath('userData'))
  const writer = createBackupService(db,paths,app.getVersion())
  const history = createBackupHistory(paths,parseMetadata)
  const validator = createBackupValidator(paths,backupMigrations)
  const retention = createBackupRetention(paths,history,validator)
  let session: { id:number; stamp:string; until:number; expiresAt:number } | undefined
  let preview: { backup:BackupMetadata; until:number } | undefined
  let generation = 0
  let quitting = false
  let detached = false
  let ownWork = false
  let closeRequested = false

  function revoke(): void {
    generation++
    session = undefined
    preview = undefined
  }
  function trusted(event: Event): boolean {
    if (offline || detached || quitting || owner.isDestroyed() || event.sender !== owner) return false
    const frame = event.senderFrame
    if (!frame || frame !== owner.mainFrame || !allowedPage(frame.url,expected)) return false
    access.requireFeature('backupRestore')
    return true
  }
  function admin(by: 'username'|'id', value: string|number) {
    const predicate = by === 'id' ? 'u.id = ?' : 'u.username = ?'
    return db.prepare(
      'SELECT u.id,u.password_hash FROM users u JOIN roles r ON r.id=u.role_id WHERE ' +
      predicate + " AND u.is_active=1 AND r.code='admin'"
    ).get(value)
  }
  function authorized(event: Event, epoch: number): boolean {
    if (!trusted(event) || restricted() || epoch !== generation || !session) return false
    if (performance.now() >= session.until || Date.now() >= session.expiresAt) {
      revoke()
      return false
    }
    const row = admin('id',session.id)
    if (!row || typeof row.password_hash !== 'string' || fingerprint(row.password_hash) !== session.stamp) {
      revoke()
      return false
    }
    return true
  }

  async function unlock(event: Event, args: unknown[]): Promise<Reply> {
    revoke()
    const epoch = generation
    const [username,password] = args
    if (args.length !== 2 || typeof username !== 'string' || !username.trim() || username.length > 100 ||
        typeof password !== 'string' || !password || password.length > 1024 ||
        Buffer.byteLength(password,'utf8') > 1024 || /[\uD800-\uDFFF]/u.test(password)) return invalid
    if (performance.now() < retryAfter) return denied
    const row = admin('username',username.trim())
    const hash = typeof row?.password_hash === 'string' ? row.password_hash : dummyHash
    const matches = await verifyPassword(password,hash)
    if (!matches || !row || typeof row.id !== 'number' || hash === dummyHash) {
      if (++failures >= 5) retryAfter = performance.now() + 60_000
      return denied
    }
    if (!trusted(event) || restricted() || generation !== epoch || admin('id',row.id)?.password_hash !== hash) return denied
    failures = retryAfter = 0
    const expiresAt = Date.now()+ttl
    session = {id:row.id,stamp:fingerprint(hash),until:performance.now()+ttl,expiresAt}
    return {ok:true,data:{expiresAt}}
  }

  async function restore(event: Event, epoch: number, input: unknown): Promise<Reply> {
    if (!exact(input,['backupId','confirmed']) || !validId(input.backupId) || input.confirmed !== true) return invalid
    const selected = preview
    preview = undefined
    const id = input.backupId
    if (!selected || selected.backup.id !== id || selected.until <= performance.now()) return denied
    const current = await validator.validateBackup(id)
    if (!current.ok) return current
    if (!isDeepStrictEqual(current.data.backup,selected.backup)) return {ok:false,code:'CHECKSUM_MISMATCH'}
    if (!authorized(event,epoch)) return denied
    const answer = await dialog.showMessageBox(window,{
      type:'warning',title:'Aura POS',buttons:['Cancel / إلغاء','Restore / استعادة'],
      defaultId:0,cancelId:0,noLink:true,
      message:'Replace all shop data and accounts? / استبدال بيانات المتجر والحسابات بالكامل؟',
      detail: selected.backup.createdAt + '\n' + id +
        '\nLater sales will be replaced. Aura POS will close.\nستُستبدل المبيعات اللاحقة وسيُغلق البرنامج.'
    })
    if (answer.response !== 1) return {ok:false,code:'CANCELLED'}
    if (!authorized(event,epoch) || selected.until <= performance.now()) return denied
    if (db.isTransaction || !app.hasSingleInstanceLock() || !backupScheduler) return busy

    // Pin the preview through the final offline validation. Safety copies have their own ID.
    const service = createBackupRestoreService({
      paths, appVersion:app.getVersion(), migrations:backupMigrations, createBackupService,
      createBackupValidator: (p,m) => {
        const actual = createBackupValidator(p,m)
        return {async validateBackup(candidate) {
          const checked = await actual.validateBackup(candidate)
          if (candidate === id && checked.ok && !isDeepStrictEqual(checked.data.backup,selected.backup)) {
            return {ok:false as const,code:'CHECKSUM_MISMATCH' as const}
          }
          return checked
        }}
      }
    })
    let result: RestoreResult = {ok:false,code:'RESTORE_FAILED'}
    try {
      await backupScheduler.stop()
      if (!authorized(event,epoch) || selected.until <= performance.now() ||
          !app.hasSingleInstanceLock() || db.isTransaction) {
        result = denied
      } else {
        offline = true
        revoke()
        closeDatabase()
        if (db.isOpen) throw new Error('DATABASE_STILL_OPEN')
        result = await service.restoreOffline({backupId:id,confirmed:true})
      }
    } catch {
      result = {ok:false,code:'RECOVERY_REQUIRED'}
    } finally {
      // After draining or closing, never resume with stale DB references.
      offline = true
      revoke()
      try {
        await dialog.showMessageBox({
          type:result.ok?'info':'error',title:'Aura POS',
          message:result.ok ? 'Restore complete. Reopen Aura POS.\nتمت الاستعادة. أعد فتح البرنامج.' :
            'Restore stopped. Keep recovery files.\nتوقفت الاستعادة. احتفظ بملفات الاسترداد.\n'+result.code
        })
      } finally { setImmediate(() => app.quit()) }
    }
    return result
  }

  async function dispatch(cmd: Command,event: Event,args: unknown[]): Promise<Reply> {
    if (!trusted(event)) return denied
    if (cmd === 'lock') {
      if (args.length) return invalid
      revoke()
      return {ok:true,data:null}
    }
    if (restricted()) { revoke(); return denied }
    if (working || db.isTransaction) return busy
    const epoch = generation
    if (cmd !== 'unlock' && !authorized(event,epoch)) return denied
    working = ownWork = true
    try {
      if (cmd === 'unlock') return await unlock(event,args)
      const single = cmd==='history' || cmd==='preview' || cmd==='restore' || cmd==='configure'
      if (args.length !== (single?1:0)) return invalid
      const input = args[0]
      if (cmd === 'restore') return await restore(event,epoch,input)
      let reply: Reply
      switch (cmd) {
        case 'list': reply = await history.listBackups(); break
        case 'history':
          if (!record(input)) return invalid
          reply = await history.getHistory(input)
          break
        case 'create': {
          const saved = await writer.createBackup({kind:'manual'})
          if (!saved.ok) return saved
          const checked = await validator.validateBackup(saved.data.id)
          if (!checked.ok) return checked
          reply = isDeepStrictEqual(checked.data.backup,saved.data) ? saved : {ok:false,code:'CHECKSUM_MISMATCH'}
          break
        }
        case 'preview': {
          preview = undefined
          if (!validId(input)) return invalid
          const checked = await validator.validateBackup(input)
          if (checked.ok && authorized(event,epoch)) {
            preview = {backup:checked.data.backup,until:performance.now()+60_000}
          }
          reply = checked
          break
        }
        case 'retention': {
          const plan = await retention.preview()
          if (!plan.ok) return plan
          const {entries,removableDatabaseBytes} = plan.data
          reply = {ok:true,data:{entries,removableDatabaseBytes}}
          break
        }
        case 'configure':
        case 'schedule': {
          if (!backupScheduler) return {ok:false,code:'STORAGE_UNAVAILABLE'}
          if (cmd === 'configure') {
            if (!exact(input,['enabled','times','weekdays']) || typeof input.enabled !== 'boolean' ||
                !Array.isArray(input.times) || !Array.isArray(input.weekdays)) return invalid
            const schedule: BackupSchedule = {enabled:input.enabled,times:input.times,weekdays:input.weekdays}
            backupScheduler.configure(schedule)
          }
          reply = {ok:true,data:backupScheduler.getSchedule()}
          break
        }
        default: return denied
      }
      return authorized(event,epoch) ? reply : denied
    } finally {
      working = ownWork = false
      if (quitting) setImmediate(() => app.quit())
      else if (closeRequested && !offline) setImmediate(() => { if (!window.isDestroyed()) window.close() })
    }
  }

  function beforeQuit(event: {preventDefault():void}): void {
    quitting = true
    revoke()
    if (ownWork) event.preventDefault()
  }
  function detach(): void {
    detached = true
    revoke()
    for (const cmd of commands) ipcMain.removeHandler('aura:backup:'+cmd)
    app.removeListener('before-quit',beforeQuit)
  }
  for (const cmd of commands) {
    ipcMain.handle('aura:backup:'+cmd,async (event,...args: unknown[]):Promise<Reply> => {
      try { return await dispatch(cmd,event,args) }
      catch (error) {
        const message = error instanceof Error ? error.message : ''
        if (message === 'FEATURE_UNAVAILABLE') return denied
        if (message === 'BUSY') return busy
        if (message === 'INVALID_SCHEDULE') return invalid
        return {ok:false,code:'BACKUP_FAILED'}
      }
    })
  }
  owner.on('did-start-navigation',revoke)
  owner.on('render-process-gone',revoke)
  app.on('before-quit',beforeQuit)
  window.on('close',event => {
    if (ownWork) {
      event.preventDefault()
      closeRequested = true
      revoke()
    }
  })
  window.once('closed',detach)
  return revoke
}
