import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { registerHooks } from 'node:module'

const exposed = new Map()
const handlers = new Map()
const calls = []
const app = { isPackaged: true }
const ipcMain = {
  handle(name, fn) {
    assert.ok(!handlers.has(name), 'duplicate handler: ' + name)
    handlers.set(name, fn)
  },
  removeHandler(name) { handlers.delete(name) }
}
const contextBridge = {
  exposeInMainWorld(name, value) {
    assert.ok(!exposed.has(name), 'duplicate bridge: ' + name)
    exposed.set(name, value)
  }
}
const ipcRenderer = Object.assign(new EventEmitter(), {
  async invoke(...args) { calls.push(args) }
})
globalThis.__bridgeMocks = { app, ipcMain, contextBridge, ipcRenderer }
let revision = 0
const hooks = registerHooks({
  resolve(spec, ctx, next) {
    if (spec === 'electron') return {
      url:'data:text/javascript,export const {app,ipcMain,contextBridge,ipcRenderer}=globalThis.__bridgeMocks',
      shortCircuit:true
    }
    if (spec === '@electron-toolkit/preload') throw Error('Generic preload dependency imported')
    if (spec.startsWith('./') && !spec.endsWith('.ts')) {
      const suffix = ctx.parentURL.includes('/preload/') ? '?revision=' + revision : ''
      return next(spec + '.ts' + suffix, ctx)
    }
    return next(spec,ctx)
  }
})
after(() => {
  hooks.deregister()
  delete globalThis.__bridgeMocks
  delete process.isMainFrame
  delete process.contextIsolated
  delete process.sandboxed
})

async function load(isMainFrame, contextIsolated, sandboxed = true) {
  exposed.clear()
  calls.length = 0
  process.sandboxed = sandboxed
  process.isMainFrame = isMainFrame
  process.contextIsolated = contextIsolated
  await import('../src/preload/index.ts?revision=' + (++revision))
}

const contract = {
  auraEdition: { getInfo: ['aura:edition:info'] },
  auraSetup: {
    getStartupState: ['aura:setup:state'],
    completeSetup: ['aura:setup:complete', { storeNameEn:'Test' }]
  },
  auraAudit: { list: ['aura:audit:list',{}] },
  auraStaff: {
    list: ['aura:staff:list'],
    create: ['aura:staff:create',{username:'test'}],
    edit: ['aura:staff:edit',{id:1}],
    setActive: ['aura:staff:active',{id:1,active:false}],
    resetPassword: ['aura:staff:password',{id:1,password:'fixture'}]
  },
  auraAuth: {
    changePassword: ['aura:auth:change-password',{currentPassword:'fixture',newPassword:'replacement'}],
    login: ['aura:auth:login',{username:'fixture',password:'fixture value'}],
    logout: ['aura:auth:logout'],
    getSession: ['aura:auth:session'],
    lock: ['aura:auth:lock'],
    unlock: ['aura:auth:unlock','fixture value'],
    getPermissions: ['aura:auth:permissions'],
    onSessionChanged: null
  },
  auraBackup: {
    unlock: ['aura:backup:unlock','fixture','fixture value'],
    lock: ['aura:backup:lock'],
    listBackups: ['aura:backup:list'],
    getHistory: ['aura:backup:history',{kind:'manual'}],
    createManualBackup: ['aura:backup:create'],
    previewRestore: ['aura:backup:preview','backup-id'],
    restoreBackup: ['aura:backup:restore',{backupId:'backup-id',confirmed:true}],
    getSchedule: ['aura:backup:schedule'],
    setSchedule: ['aura:backup:configure',{enabled:false}],
    previewRetention: ['aura:backup:retention']
  }
}

test('only the six fixed bridges are exposed and each method invokes its own channel',async()=>{
  await load(true,true)
  assert.deepEqual([...exposed.keys()].sort(),Object.keys(contract).sort())
  assert.equal(calls.length,0)
  for(const [key, methods] of Object.entries(contract)){
    const bridge = exposed.get(key)
    assert.ok(Object.isFrozen(bridge))
    assert.deepEqual(Object.getOwnPropertyNames(bridge).sort(),Object.keys(methods).sort())
    for(const [method, expected] of Object.entries(methods)){
      if (expected === null) {
        const off = bridge[method](() => {})
        assert.equal(typeof off,'function')
        off()
        continue
      }
      await bridge[method](...expected.slice(1),'extra argument')
      assert.deepEqual(calls.splice(0),[expected])
    }
  }
  await exposed.get('auraBackup').getHistory()
  assert.deepEqual(calls,[['aura:backup:history',{}]])
})

test('subframes receive no bridges',async()=>{
  await load(false,true)
  assert.equal(exposed.size,0)
})

test('missing context isolation never installs a fallback API',async()=>{
  await load(true,false)
  assert.equal(exposed.size,0)
})

test('no bridge is published if Electron reports an unsandboxed renderer',async()=>{
  await load(true,true,false)
  assert.equal(exposed.size,0)
})

test('sandboxed preload imports only local modules and the electron runtime',async()=>{
  const seen = new Set()
  const check = registerHooks({
    resolve(spec,ctx,next){
      if(ctx.parentURL?.includes('/src/preload/')){
        if(!spec.startsWith('./') && !['../shared/authIpc.ts','../shared/staff.ts','../shared/audit.ts'].includes(spec)) seen.add(spec)
      }
      return next(spec,ctx)
    }
  })
  try { await load(true,true) } finally { check.deregister() }
  assert.deepEqual([...seen],['electron'])
})

test('a restricted process without isMainFrame still excludes embedded documents',async()=>{
  try {
    globalThis.window = {top:{}}
    await load(undefined,true)
    assert.equal(exposed.size,0)
    globalThis.window.top = globalThis.window
    await load(undefined,true)
    assert.equal(exposed.size,6)
  } finally { delete globalThis.window }
})

const expected = 'file:///app/out/renderer/index.html'
async function register(t) {
  const { registerEditionIpc } = await import('../src/main/editionIpc.ts')
  const win = new EventEmitter()
  const frame = {url:expected + '#settings'}
  const sender = {mainFrame:frame,isDestroyed:()=>false}
  win.webContents = sender
  registerEditionIpc(win,expected)
  t.after(()=>win.emit('closed'))
  return {win, event:{sender,senderFrame:frame}, info:handlers.get('aura:edition:info')}
}

test('edition info accepts the owning page and handles window recreation',async t=>{
  const first = await register(t)
  assert.equal(first.info(first.event).edition,'standard')
  first.win.emit('closed')
  assert.equal(handlers.size,0)
  const second = await register(t)
  assert.equal(second.info(second.event).edition,'standard')
  assert.throws(()=>second.info(first.event),/FORBIDDEN/)
})

test('edition info rejects other windows, subframes, unexpected pages and destroyed owners',async t=>{
  const {info,event} = await register(t)
  assert.throws(()=>info({...event,sender:{}}),/FORBIDDEN/)
  assert.throws(()=>info({...event,senderFrame:{url:expected}}),/FORBIDDEN/)
  assert.throws(()=>info({...event,senderFrame:null}),/FORBIDDEN/)
  event.senderFrame.url = 'file:///app/out/renderer/other.html'
  assert.throws(()=>info(event),/FORBIDDEN/)
  event.senderFrame.url = expected
  event.sender.isDestroyed = ()=>true
  assert.throws(()=>info(event),/FORBIDDEN/)
})
