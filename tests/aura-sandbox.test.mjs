// Execute the actual main entry with simulated Electron events and a disposable shop.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { registerHooks } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate as tick } from 'node:timers/promises'

test('sandbox defaults precede readiness and apply to initial and reopened windows', async t => {
  const root = mkdtempSync(join(tmpdir(),'aura-sandbox-'))
  const app = new EventEmitter()
  const channels = new Map()
  const windows = []
  let db, failure, ready = false, enabled = false
  const ipcMain = {
    handle(name,fn) {
      assert.ok(!channels.has(name), 'duplicate channel ' + name)
      channels.set(name,fn)
    },
    removeHandler(name) { channels.delete(name) }
  }
  Object.assign(app,{
    isPackaged:true, getPath:()=>root, getVersion:()=> '1.0.0',
    requestSingleInstanceLock:()=>true, isReady:()=>ready,
    enableSandbox() { assert.equal(ready,false); enabled=true },
    whenReady() { ready=true; return Promise.resolve() },
    quit() { failure = failure || Error('Unexpected shutdown') }
  })
  class BrowserWindow extends EventEmitter {
    static getAllWindows() { return windows.filter(w=>!w.closed) }
    constructor(options) {
      super()
      this.options = options
      this.webContents = Object.assign(new EventEmitter(),{
        setWindowOpenHandler:fn=>{ this.popup=fn }
      })
      windows.push(this)
    }
    loadFile() { this.loaded=true }
    close() { this.closed=true; this.emit('closed') }
  }
  globalThis.__dirname=process.cwd()
  globalThis.__sandboxTest = {
    app, BrowserWindow, ipcMain, shell:{}, powerMonitor:new EventEmitter(),
    dialog:{showErrorBox:(_title,msg)=>{failure=Error(msg)}},
    is:{dev:false}, electronApp:{setAppUserModelId(){}}, optimizer:{watchWindowShortcuts(){}},
    initializeDatabase() { db=new DatabaseSync(join(root,'shop.db')); return db },
    closeDatabase() { if(db?.isOpen) db.close() }
  }
  const hooks=registerHooks({
    resolve(spec,ctx,next) {
      if (['electron','@electron-toolkit/utils','./database/connection','../database/connection'].includes(spec)) {
        return {shortCircuit:true,url:'data:text/javascript,export const {app,BrowserWindow,ipcMain,shell,powerMonitor,dialog,is,electronApp,optimizer,initializeDatabase,closeDatabase}=globalThis.__sandboxTest'}
      }
      if(spec.startsWith('.') && !spec.endsWith('.ts')) return next(spec+'.ts',ctx)
      return next(spec,ctx)
    }
  })
  t.after(async()=>{
    const {backupScheduler}=await import('../src/main/backup/installBackupScheduler.ts')
    await backupScheduler?.stop()
    for(const win of BrowserWindow.getAllWindows()) win.close()
    if(db?.isOpen) db.close()
    hooks.deregister()
    delete globalThis.__sandboxTest
    delete globalThis.__dirname
    rmSync(root,{recursive:true,force:true,maxRetries:5})
  })
  await import('../src/main/index.ts')
  await tick()
  if(failure) throw failure
  assert.equal(enabled,true,'Global sandbox must be enabled before app readiness')
  for(let i=0;i<2;i++){
    if(i) app.emit('activate')
    const win=windows[i]
    assert.ok(win?.loaded)
    const prefs=win.options.webPreferences
    for(const key of ['sandbox','contextIsolation','webSecurity']) assert.equal(prefs[key],true,key)
    for(const key of ['nodeIntegration','nodeIntegrationInWorker','nodeIntegrationInSubFrames',
      'webviewTag','allowRunningInsecureContent']) assert.equal(prefs[key],false,key)
    assert.equal(win.popup({url:'about:blank'}).action,'deny')
    for(const channel of ['aura:edition:info','aura:setup:state','aura:backup:list']) assert.ok(channels.has(channel))
    win.close()
    assert.equal(channels.size,0)
  }
})
