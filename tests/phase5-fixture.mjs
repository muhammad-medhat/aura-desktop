// Full application wiring with a disposable database and an in-process Electron transport.
// Each edition is run in a separate Node test process, like a separate app start.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { registerHooks } from 'node:module'
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate as tick } from 'node:timers/promises'
import exercise from '../scripts/auth-flow.cjs'
import { createAuthStore } from '../src/renderer/src/contexts/authStore.ts'

export async function phase5(t, edition) {
  const root = mkdtempSync(join(tmpdir(),'aura-phase5-'))
  const page = {}
  const channels = new Map()
  const ipcMain = {
    handle(key,fn) { assert.ok(!channels.has(key)); channels.set(key,fn) },
    removeHandler(key) { channels.delete(key) }
  }
  let db,win,ready=false,failure,stop
  const ipcRenderer = Object.assign(new EventEmitter(),{
    async invoke(key,...args) {
      const sender = win.webContents
      const reply=await channels.get(key)({sender,senderFrame:sender.mainFrame},...structuredClone(args))
      return structuredClone(reply)
    }
  })
  class BrowserWindow extends EventEmitter {
    static getAllWindows() { return win && !win.closed ? [win] : [] }
    constructor(options) {
      super()
      win=this
      assert.equal(options.webPreferences.sandbox,true)
      assert.equal(options.webPreferences.contextIsolation,true)
      this.webContents=Object.assign(new EventEmitter(),{
        setWindowOpenHandler(){},isDestroyed:()=>!!this.closed,isFocused:()=>true,
        getURL:()=>this.webContents.mainFrame.url
      })
    }
    isDestroyed(){return !!this.closed}
    isFocused(){return true}
    loadFile(path) {
      this.webContents.mainFrame={
        url:pathToFileURL(path).href,detached:false,
        send:(channel,payload)=>ipcRenderer.emit(channel,{},structuredClone(payload))
      }
      this.webContents.emit('did-navigate')
    }
    close(){this.closed=true;this.emit('closed')}
  }
  const app=Object.assign(new EventEmitter(),{
    isPackaged:edition==='standard',getPath:()=>root,getVersion:()=> '1.0.0',
    requestSingleInstanceLock:()=>true,hasSingleInstanceLock:()=>true,
    enableSandbox(){},isReady:()=>ready,whenReady(){ready=true;return Promise.resolve()},
    quit(){failure??=Error('Unexpected shutdown')}
  })
  const powerMonitor=new EventEmitter()
  globalThis.__dirname=process.cwd()
  globalThis.__phase5={
    app,BrowserWindow,ipcMain,ipcRenderer,powerMonitor,shell:{},
    contextBridge:{exposeInMainWorld(name,value){page[name]=value}},
    dialog:{showErrorBox:(_,msg)=>{failure=Error(msg)}},
    is:{dev:false},electronApp:{setAppUserModelId(){}},optimizer:{watchWindowShortcuts(){}},
    initializeDatabase(){
      mkdirSync(join(root,'database'),{recursive:true})
      db=new DatabaseSync(join(root,'database','aura-pos.db'))
      db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF')
      return db
    },
    closeDatabase(){if(db?.isOpen)db.close()}
  }
  const env={...process.env}
  delete process.env.ELECTRON_RENDERER_URL
  process.env.AURA_PREVIEW_EDITION='pro' // packaged Standard must ignore this
  process.sandboxed=process.isMainFrame=process.contextIsolated=true
  const hooks=registerHooks({resolve(spec,ctx,next){
    if(['electron','@electron-toolkit/utils','./database/connection','../database/connection'].includes(spec)){
      return {shortCircuit:true,url:'data:text/javascript,export const {app,BrowserWindow,ipcMain,ipcRenderer,contextBridge,powerMonitor,shell,dialog,is,electronApp,optimizer,initializeDatabase,closeDatabase}=globalThis.__phase5'}
    }
    if(spec.startsWith('.')&&!spec.endsWith('.ts'))return next(spec+'.ts',ctx)
    return next(spec,ctx)
  }})
  t.after(async()=>{
    stop?.()
    const {backupScheduler}=await import('../src/main/backup/installBackupScheduler.ts')
    await backupScheduler?.stop()
    if(win&&!win.closed)win.close()
    if(db?.isOpen)db.close()
    hooks.deregister()
    delete globalThis.__phase5
    delete globalThis.__dirname
    for(const k of ['sandboxed','isMainFrame','contextIsolated'])delete process[k]
    for(const k of ['AURA_PREVIEW_EDITION','ELECTRON_RENDERER_URL']){
      if(env[k]===undefined)delete process.env[k]
      else process.env[k]=env[k]
    }
    rmSync(root,{recursive:true,force:true,maxRetries:5})
  })
  await import('../src/main/index.ts')
  await tick()
  if(failure)throw failure
  await import('../src/preload/index.ts')
  const store=createAuthStore(page.auraAuth)
  stop=store.start()
  await tick()
  assert.equal(store.getSnapshot().status,'signedOut')
  let sawAdmin=false, sawTemporary=false, sawCashier=false
  const off=store.subscribe(()=>{
    const state=store.getSnapshot()
    if(state.session?.mustChangePassword) {
      assert.equal(state.permissions.length,0)
      sawTemporary=true
    }
    if(state.status!=='authenticated')assert.equal(state.permissions.length,0)
    if(state.session?.user?.role==='admin' && store.actions.can('users.manage'))sawAdmin=true
    if(state.session?.user?.role==='cashier' && store.actions.can('sales.create'))sawCashier=true
  })
  assert.equal(await exercise(page,edition),'ok')
  await tick()
  off()
  assert.ok(sawAdmin&&sawTemporary&&sawCashier)
  assert.equal(store.getSnapshot().status,'signedOut')
  assert.equal((await page.auraSetup.getStartupState()).state.screen,'login')
  assert.equal((await page.auraSetup.completeSetup({})).code,'SETUP_CLOSED')
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok')
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
  assert.equal(db.prepare('SELECT count(*) n FROM users').get().n,3)
  assert.ok(db.prepare("SELECT 1 FROM security_audit WHERE action='password' AND outcome='success'").get())
  win.close()
  assert.equal(channels.size,0)
  assert.equal(powerMonitor.listenerCount('lock-screen'),0)
}
