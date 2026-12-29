const exercise = require('./auth-flow.cjs')
// Run with Node after npm run build. Electron child receives only a new disposable profile.
const fs = require('node:fs')
const path = require('node:path')
const {tmpdir} = require('node:os')
const {pathToFileURL} = require('node:url')
const {spawnSync} = require('node:child_process')
const assert = require('node:assert/strict')
const main = path.resolve('out/main/index.js')
if (!process.versions.electron) {
  const edition = process.argv.includes('--pro') ? 'pro' : 'standard'
  const electron = require('electron')
  for (const f of [main,'out/preload/index.js','out/renderer/index.html']) fs.accessSync(f)
  const root = fs.mkdtempSync(path.join(tmpdir(),'aura-native-'))
  try {
    const profile = path.join(root,'profile')
    fs.mkdirSync(profile)
    const env = {...process.env, APPDATA:root, LOCALAPPDATA:root, AURA_TEST_ROOT:root}
    for (const k of ['ELECTRON_RUN_AS_NODE','ELECTRON_RENDERER_URL','AURA_PREVIEW_EDITION']) delete env[k]
    if (edition === 'pro') env.AURA_PREVIEW_EDITION = 'pro'
    const p = spawnSync(electron,['--user-data-dir='+profile,__filename],{env,stdio:'inherit',timeout:90000})
    if (p.error) throw p.error
    assert.equal(p.status,0,'Electron failed')
    assert.equal(fs.readFileSync(path.join(root,'passed'),'utf8'),'ok')
    console.log('PASS '+edition+' native Electron setup, lock, backup, history, validation, schedule, retention preview and relock')
  } finally { fs.rmSync(root,{recursive:true,force:true,maxRetries:8,retryDelay:250}) }
} else {
  const {app} = require('electron')
  const root = process.env.AURA_TEST_ROOT
  const profile = path.join(root,'profile')
  assert.ok(path.basename(root).startsWith('aura-native-') && path.isAbsolute(root))
  assert.equal(path.dirname(root),path.resolve(tmpdir()))
  app.setPath('userData',profile)
  app.setPath('sessionData',profile)
  const file = path.join(profile,'database','aura-pos.db')
  assert.ok(!fs.existsSync(file))
  function fail(err) { console.error(err); app.exit(1) }
  setTimeout(()=>fail(Error('Native smoke test timeout')),60000).unref()
  app.once('browser-window-created',(_,win)=>{
    const wc = win.webContents
    wc.once('preload-error', (_event, _file, err) => fail(err))
    wc.once('did-finish-load',async()=>{
      try {
        assert.equal(app.getPath('userData'),profile)
        assert.ok(fs.statSync(file).size>0)
        assert.equal(wc.getURL().split('#')[0],pathToFileURL(path.resolve('out/renderer/index.html')).href)
        assert.equal(app.commandLine.hasSwitch('no-sandbox'), false, 'Sandbox disabled by launch arguments')
        const pid = wc.getOSProcessId()
        assert.ok(pid > 0 && pid !== process.pid, 'Expected a separate renderer process')
        const renderer = app.getAppMetrics().find(item => item.pid === pid)
        assert.ok(renderer, 'Renderer process missing from Electron metrics')
        if (process.platform === 'win32' || process.platform === 'darwin') {
          assert.equal(renderer.sandboxed, true, 'OS renderer sandbox was not confirmed')
          console.log('PASS OS renderer sandbox')
        }
        const edition = process.env.AURA_PREVIEW_EDITION === 'pro' ? 'pro' : 'standard'
        const check = await wc.executeJavaScript('('+exercise.toString()+')(window,'+JSON.stringify(edition)+')')
        assert.equal(check,'ok')
        console.log('PASS isolated preload and dedicated bridges')
        console.log('PASS auraAuth login, permissions, lock, unlock, logout and session notifications')
        const dir = path.join(profile,'backups','manual')
        for (const ext of ['.db','.json']) assert.equal(fs.readdirSync(dir).filter(n=>n.endsWith(ext)).length,1)
        fs.writeFileSync(path.join(root,'passed'),'ok',{flag:'wx'})
        app.quit()
      } catch (err) { fail(err) }
    })
  })
  import(pathToFileURL(main).href).catch(fail)
}
