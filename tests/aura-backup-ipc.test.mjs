// Electron boundary simulation. No module here may load the production DB connection.
import test, {after} from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readdirSync, rmSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { migrations, CURRENT_SCHEMA_VERSION as currentSchema } from '../scripts/aura-validation-migrations.mjs'
import { createBackupPaths } from '../src/main/backup/backupPaths.ts'
import { hashPassword } from '../src/main/services/passwordService.ts'

const root = mkdtempSync(join(tmpdir(),'aura-ipc-'))
const paths=createBackupPaths(root)
paths.ensureDirectories()
mkdirSync(join(root,'database'))
const file=join(root,'database','aura-pos.db')
const db=new DatabaseSync(file)
const app=new EventEmitter()
const powerMonitor=new EventEmitter()
const win=new EventEmitter()
const owner=new EventEmitter()
const frame={url:'http://localhost:5173/#settings'}
const event={sender:owner,senderFrame:frame}
const handlers=new Map()
const pass='test-only backup password'
const user='owner'
const hash=await hashPassword(pass)
let closed=false,confirm=()=>0,api,dialogs=0,locked=true,quits=0
const ipcMain={
  handle(key,fn){assert.equal(handlers.has(key),false);handlers.set(key,fn)},
  removeHandler(key){handlers.delete(key)}
}
const invoke=(channel,...args)=>handlers.get(channel)(event,...args)
const raw=(key,...args)=>invoke('aura:backup:'+key,...args)
const unlock=()=>api.unlock(user,pass)
Object.assign(app,{getPath:()=>root,getVersion:()=>'1.0.0',hasSingleInstanceLock:()=>locked,
  isPackaged:false,quit:()=>{quits++}})
Object.assign(owner,{mainFrame:frame,isDestroyed:()=>closed})
Object.assign(win,{webContents:owner,isDestroyed:()=>closed,close:()=>{closed=true;win.emit('closed')}})
const dialog={async showMessageBox(...args) {
  if (args.length===1) return {response:0}
  dialogs++
  assert.equal(args[1].defaultId,0)
  assert.equal(args[1].cancelId,0)
  return {response:confirm()}
}}
globalThis.__auraMocks={app,dialog,powerMonitor,ipcMain,ipcRenderer:{invoke},
  contextBridge:{exposeInMainWorld(name,bridge){assert.equal(name,'auraBackup');api=bridge}},
  backupMigrations:migrations, closeDatabase(){db.close()}}
globalThis.__dirname=process.cwd()
process.env.ELECTRON_RENDERER_URL='http://localhost:5173/'
delete process.env.AURA_PREVIEW_EDITION
process.isMainFrame=true
process.contextIsolated=true
process.sandboxed=true
const hooks=registerHooks({
  resolve(spec,ctx,next){
    if (spec==='../editionIpc' && ctx.parentURL.endsWith('/backupIpc.ts')) {
      return {url:'data:text/javascript,export const access={requireFeature(key){return globalThis.__auraMocks.requireFeature(key)}}',shortCircuit:true}
    }
    if (['electron','../database/connection','../database/migrate'].includes(spec)) {
      return {url:'data:text/javascript,export const {app,dialog,powerMonitor,ipcMain,ipcRenderer,contextBridge,backupMigrations,closeDatabase}=globalThis.__auraMocks',shortCircuit:true}
    }
    if (spec.startsWith('.') && !spec.endsWith('.ts')) return next(spec+'.ts',ctx)
    return next(spec,ctx)
  }
})
const {registerBackupIpc}=await import('../src/main/backup/backupIpc.ts')
const schedulerModule=await import('../src/main/backup/installBackupScheduler.ts')
const {access}=await import('../src/main/editionIpc.ts')
globalThis.__auraMocks.requireFeature=access.requireFeature
await import('../src/preload/backupBridge.ts')
hooks.deregister()
after(async()=>{
  await schedulerModule.backupScheduler?.stop()
  if (db.isOpen) db.close()
  rmSync(root,{recursive:true,force:true,maxRetries:3})
})
for (const m of migrations) db.exec(m.sql)
db.exec(`PRAGMA user_version=${currentSchema}; INSERT INTO settings VALUES ('setup.admin_created','1')`)
const insert=db.prepare('INSERT INTO users(role_id,username,display_name,password_hash) SELECT id,?,?,? FROM roles WHERE code=?')
insert.run(user,'Owner',hash,'admin')
insert.run('staff','Staff',hash,'cashier')
schedulerModule.installBackupScheduler(db,{schedule:{enabled:false,times:['20:00'],weekdays:[0,1,2,3,4,5,6]}})
await schedulerModule.backupScheduler.checkNow()
let restricted=false
registerBackupIpc(win,db,()=>restricted)
let id
test('preload exposes a narrow frozen bridge without invoke or deletion',()=>{
  assert.ok(Object.isFrozen(api))
  assert.equal(api.invoke,undefined)
  assert.equal(api.applyRetention,undefined)
  assert.equal(handlers.size,10)
})
test('mandatory password change blocks even valid backup credentials and revokes old access',async()=>{
  assert.equal((await unlock()).ok,true)
  restricted=true
  try {
    assert.equal((await api.listBackups()).code,'FORBIDDEN')
    assert.equal((await unlock()).code,'FORBIDDEN')
  } finally { restricted=false }
  assert.equal((await api.listBackups()).code,'FORBIDDEN')
})
test('locked requests have no backup side effects',async()=>{
  for(const fn of [api.listBackups,api.createManualBackup,api.getHistory,api.getSchedule,api.previewRetention]) {
    assert.equal((await fn()).code,'FORBIDDEN')
  }
  assert.deepEqual(readdirSync(paths.directories.manual),[])
})
test('foreign windows, child frames and navigated pages are denied',async()=>{
  const handler=handlers.get('aura:backup:unlock')
  for(const e of [{sender:{},senderFrame:frame},{sender:owner,senderFrame:{...frame}},{sender:owner,senderFrame:null}]) {
    assert.equal((await handler(e,user,pass)).code,'FORBIDDEN')
  }
  frame.url='http://localhost:5173/other'
  assert.equal((await unlock()).code,'FORBIDDEN')
  frame.url='http://localhost:5173/#backups'
})
test('edition enforcement runs in main',async()=>{
  const old=access.requireFeature
  try {
    globalThis.__auraMocks.requireFeature=()=>{throw new Error('FEATURE_UNAVAILABLE')}
    assert.equal((await unlock()).code,'FORBIDDEN')
  }finally{globalThis.__auraMocks.requireFeature=old}
})
test('repeated invalid passwords are throttled and refused uniformly',async t=>{
  const p=await import('node:perf_hooks')
  let clock=p.performance.now()
  t.mock.method(p.performance,'now',()=>clock)
  for(let i=0;i<5;i++) assert.equal((await api.unlock('unknown',pass)).code,'FORBIDDEN')
  assert.equal((await unlock()).code,'FORBIDDEN')
  clock+=61000
  assert.ok((await unlock()).ok)
  await api.lock()
})
test('incorrect passwords, cashier and disabled administrator fail identically',async()=>{
  assert.equal((await api.unlock(user,'wrong')).code,'FORBIDDEN')
  assert.equal((await api.unlock('staff',pass)).code,'FORBIDDEN')
  db.exec("UPDATE users SET is_active=0 WHERE username='owner'")
  assert.equal((await unlock()).code,'FORBIDDEN')
  db.exec("UPDATE users SET is_active=1 WHERE username='owner'")
})
test('unlock never returns secrets and lock immediately revokes access',async()=>{
  const result=await unlock()
  assert.equal(result.ok,true)
  assert.deepEqual(Object.keys(result.data),['expiresAt'])
  assert.equal((await api.lock()).ok,true)
  assert.equal((await api.listBackups()).code,'FORBIDDEN')
})
test('navigation during password verification cancels authorization',async()=>{
  const attempt=unlock()
  owner.emit('did-start-navigation')
  assert.equal((await attempt).code,'FORBIDDEN')
})
test('session expiry and account changes are enforced by main',async()=>{
  await unlock()
  const original=Date.now
  try {
    Date.now=()=>original()+310000
    assert.equal((await api.listBackups()).code,'FORBIDDEN')
  } finally {Date.now=original}
  await unlock()
  db.exec("UPDATE users SET is_active=0 WHERE username='owner'")
  assert.equal((await api.listBackups()).code,'FORBIDDEN')
  db.exec("UPDATE users SET is_active=1 WHERE username='owner'")
  assert.equal((await api.listBackups()).code,'FORBIDDEN')
})
test('rejects paths, injected backup kinds, extra fields and invalid IDs',async()=>{
  assert.equal((await unlock()).ok,true)
  for(const response of [await raw('create',{kind:'upgrade'}),await raw('list','/tmp'),
    await api.previewRestore('../database/aura-pos.db'),await api.getHistory({path:'x'}),
    await api.restoreBackup({confirmed:true,backupId:'no'}),await raw('schedule',true)]) {
    assert.equal(response.code,'INVALID_INPUT')
  }
})
test('concurrent calls cannot double-submit, manual snapshot is independently checked',async()=>{
  const creating=api.createManualBackup()
  assert.equal((await api.createManualBackup()).code,'BUSY')
  const result=await creating
  assert.equal(result.ok,true,JSON.stringify(result))
  id=result.data.id
  assert.equal(result.data.kind,'manual')
  const list=await api.listBackups()
  assert.equal(list.data.length,1)
  assert.equal(list.data[0].id,id)
  assert.equal(JSON.stringify(list).includes('password'),false)
  assert.equal((await api.getHistory({kind:'manual'})).data.length,1)
})
test('retention preview excludes its apply token',async()=>{
  const result=await api.previewRetention()
  assert.equal(result.ok,true)
  assert.equal(result.data.entries[0].reason,'MANUAL')
  assert.equal('token' in result.data,false)
})
test('schedule shares the running instance and enforces Standard edition',async()=>{
  const current=(await api.getSchedule()).data
  assert.equal((await api.setSchedule({...current,extra:true})).code,'INVALID_INPUT')
  assert.equal((await api.setSchedule({...current,times:['30:00']})).code,'INVALID_INPUT')
  assert.equal((await api.setSchedule({...current,times:['09:00','18:00']})).code,'FORBIDDEN')
  assert.equal((await api.setSchedule({...current,times:['17:30']})).ok,true)
  assert.deepEqual(schedulerModule.backupScheduler.getSchedule().times,['17:30'])
})
test('restore needs preview, exact confirmation and native approval',async()=>{
  const input={backupId:id,confirmed:true}
  assert.equal((await api.restoreBackup(input)).code,'FORBIDDEN')
  assert.equal((await api.previewRestore(id)).ok,true)
  assert.equal((await api.restoreBackup({...input,path:'x'})).code,'INVALID_INPUT')
  assert.equal((await api.restoreBackup({...input,confirmed:false})).code,'INVALID_INPUT')
  assert.equal(dialogs,0)
  assert.equal((await api.restoreBackup(input)).code,'CANCELLED')
  assert.equal(dialogs,1)
  assert.equal((await api.restoreBackup(input)).code,'FORBIDDEN')
  assert.equal(db.isOpen,true)
})
test('revocation during native confirmation blocks offline work',async()=>{
  await api.previewRestore(id)
  confirm=()=>{owner.emit('render-process-gone');return 1}
  assert.equal((await api.restoreBackup({backupId:id,confirmed:true})).code,'FORBIDDEN')
  assert.equal(db.isOpen,true)
  await unlock()
})
test('changed metadata invalidates a previously approved preview',async()=>{
  await api.previewRestore(id)
  const path=join(paths.directories.manual,readdirSync(paths.directories.manual).find(n=>n.endsWith('.json')))
  const contents=readFileSync(path,'utf8')
  writeFileSync(path,JSON.stringify({...JSON.parse(contents),appVersion:'2.0.0'}))
  assert.equal((await api.restoreBackup({backupId:id,confirmed:true})).code,'CHECKSUM_MISMATCH')
  writeFileSync(path,contents)
})
test('no single-instance lock means no replacement',async()=>{
  await api.previewRestore(id)
  locked=false
  confirm=()=>1
  assert.equal((await api.restoreBackup({backupId:id,confirmed:true})).code,'BUSY')
  locked=true
})
test('approved restore drains scheduling, closes DB, restores test shop and preserves safety copy',async()=>{
  db.exec("INSERT INTO settings VALUES ('after_backup','later')")
  assert.equal((await api.previewRestore(id)).ok,true)
  const outcome=await api.restoreBackup({backupId:id,confirmed:true})
  assert.equal(outcome.ok,true,JSON.stringify(outcome))
  assert.equal(outcome.data.status,'completed')
  assert.equal(db.isOpen,false)
  assert.equal((await schedulerModule.backupScheduler.checkNow()).status,'stopped')
  const check=new DatabaseSync(file,{readOnly:true})
  try {assert.equal(check.prepare("SELECT value FROM settings WHERE key='after_backup'").get(),undefined)}
  finally{check.close()}
  assert.equal(readdirSync(paths.directories.safety).length,2)
  assert.equal((await api.listBackups()).code,'FORBIDDEN')
  await new Promise(r=>setImmediate(r))
  assert.equal(quits,1)
})
test('closing the owner removes every backup handler',()=>{
  win.close()
  assert.equal(handlers.size,0)
})
