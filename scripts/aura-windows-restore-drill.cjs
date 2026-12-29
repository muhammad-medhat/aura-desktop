// Aura POS. Launch with Node from the project root. No database path arguments.
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const {join,resolve} = path
const {tmpdir} = require('node:os')
const {pathToFileURL} = require('node:url')
const {spawnSync} = require('node:child_process')
const assert = require('node:assert/strict')
const {randomUUID,createHash} = require('node:crypto')
const child = !!process.versions.electron
const main = resolve('out/main/index.js')
const prefix = 'aura-drill-'
const root = child ? process.env.AURA_DRILL_ROOT : fs.mkdtempSync(join(tmpdir(),prefix))
assert.equal(path.dirname(resolve(root)),resolve(tmpdir()))
assert.ok(path.basename(root).startsWith(prefix))
const profile = join(root,'profile')
const live = join(profile,'database','aura-pos.db')
const marker = join(root,'fixture')
const token = child ? process.env.AURA_DRILL_TOKEN : randomUUID()
assert.match(token,/^[0-9a-f-]{36}$/)
const username = 'drill'+token.replaceAll('-','').slice(0,16)
const receipt = step=>join(root,step+'.done')
function guard() {
  assert.equal(fs.readFileSync(marker,'utf8'),token)
  for(const dir of [root,profile,join(profile,'database'),join(profile,'backups'),join(profile,'recovery')]){
    if(fs.existsSync(dir)) assert.ok(fs.lstatSync(dir).isDirectory(),'Unsafe directory '+dir)
  }
  if(fs.existsSync(live)) regular(live)
}
function regular(file) {
  const s=fs.lstatSync(file)
  assert.ok(s.isFile() && s.nlink===1 && s.size>0,'Unexpected file '+file)
}
function database(file,write,fn) {
  guard()
  regular(file)
  if(write) assert.equal(file,live)
  const db = new (require('node:sqlite').DatabaseSync)(file,{readOnly:!write})
  try {
    db.exec('PRAGMA foreign_keys=ON')
    // This runs only in the parent Node process. The built Electron child uses its own bundle.
    const { CURRENT_SCHEMA_VERSION } = require('./aura-validation-migrations.mjs')
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, CURRENT_SCHEMA_VERSION,
      'Unexpected schema version. Rebuild Aura POS before running this drill.')
    assert.equal(db.prepare('SELECT count(*) AS n FROM users').get().n,1)
    assert.equal(db.prepare('SELECT username FROM users WHERE id=1 AND is_active=1').get()?.username,username)
    fn(db)
  } finally {db.close()}
}
function addSale(n) {
  database(live,true,db=>{
    assert.equal(db.prepare('SELECT count(*) AS n FROM sales').get().n,n-1)
    if(n===1) db.exec(`
    INSERT INTO customers(name) VALUES ('أحمد');
    INSERT INTO products(name_ar) VALUES ('سوار');
    INSERT INTO product_variants(product_id,unit_id,sku,cost_minor,price_minor)
      SELECT 1,id,'SKU',500,1250 FROM units WHERE code='pcs';
    INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled)
      VALUES(1,1,'opening',10);
    `)
    sell(db,n)
  })
}
function sell(db,n) {
  db.exec(`
    BEGIN;
    INSERT INTO sales(invoice_no,user_id,customer_id,customer_name) VALUES('INV-${n}',1,1,'أحمد');
    INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled) VALUES(1,1,'sale',-2);
    INSERT INTO sale_items(sale_id,variant_id,movement_id,sku,item_name,unit_code,quantity_scaled,unit_price_minor,unit_cost_minor,gross_minor)
      VALUES(${n},1,${n+1},'SKU','سوار','pcs',2,1250,500,2500);
    INSERT INTO payments(sale_id,user_id,direction,method,amount_minor) VALUES(${n},1,'receipt','cash',2500);
    COMMIT;
  `)
}
function check(n,file=live){
  database(file,false,db=>{
    const scalar = sql=>Object.values(db.prepare(sql).get())[0]
    assert.equal(scalar('PRAGMA integrity_check'),'ok')
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
    assert.equal(scalar('SELECT count(*) FROM sales'),n)
    assert.equal(scalar('SELECT sum(quantity_change_scaled) FROM stock_movements'),10-2*n)
    assert.equal(scalar('SELECT count(*) FROM sale_balances WHERE net_minor=2500 AND paid_minor=2500 AND balance_minor=0'),n)
    assert.equal(scalar("SELECT count(*) FROM sale_items WHERE item_name='سوار'"),n)
    assert.equal(scalar('SELECT sum(amount_minor) FROM payments'),2500*n)
  })
  for(const name of ['restore-state.json','upgrade-state.json','retention.lock'])
    assert.ok(!fs.existsSync(join(profile,'recovery',name)),name+' pending')
  assert.deepEqual(fs.readdirSync(join(profile,'recovery','staging')),[])
}
function copies(kind,count) {
  guard()
  const dir=join(profile,'backups',kind)
  assert.ok(fs.lstatSync(dir).isDirectory())
  const files=fs.readdirSync(dir)
  assert.equal(files.length,count*2,'Unexpected '+kind+' file count')
  const ids=files.filter(f=>f.endsWith('.json')).map(f=>{
    const sidecar=join(dir,f)
    const file=join(dir,f.slice(0,-5)+'.db')
    regular(sidecar);regular(file)
    const data=JSON.parse(fs.readFileSync(sidecar,'utf8'))
    assert.equal(data.kind,kind)
    assert.equal(data.sha256,createHash('sha256').update(fs.readFileSync(file)).digest('hex'))
    return {id:data.id,file}
  })
  assert.equal(new Set(ids.map(x=>x.id)).size,count)
  return ids
}
function launch(step,id=''){
  guard()
  const env={...process.env,APPDATA:root,LOCALAPPDATA:root,AURA_DRILL_ROOT:root,
    AURA_DRILL_TOKEN:token,AURA_DRILL_STEP:step,AURA_DRILL_ID:id}
  for(const k of ['ELECTRON_RUN_AS_NODE','ELECTRON_RENDERER_URL','AURA_PREVIEW_EDITION']) delete env[k]
  const p=spawnSync(require('electron'),['--user-data-dir='+profile,__filename],{env,stdio:'inherit',timeout:180000})
  if(p.error)throw p.error
  assert.equal(p.status,0,'Electron failed during '+step)
  const log=join(root,step+'.log')
  const trace=fs.existsSync(log)?fs.readFileSync(log,'utf8'):'No child trace'
  if(!['restore','undo'].includes(step)){
    if(!fs.existsSync(receipt(step)))throw Error('Electron exited before '+step+' completed. No pass recorded. Trace: '+trace)
    assert.equal(fs.readFileSync(receipt(step),'utf8'),'ok')
  }
}
function run(){
  assert.equal(process.argv.length,2,'Run without arguments')
  for(const file of [main,'out/preload/index.js','out/renderer/index.html']) fs.accessSync(file)
  fs.mkdirSync(profile)
  fs.writeFileSync(marker,token,{flag:'wx'})
  console.log('Windows drill revision 2. Follow the prompt titles. Let all windows close automatically.')
  console.log('DISPOSABLE PROFILE:',profile)
  console.log('1. Creating temporary shop. Do not enter any credentials.')
  launch('setup')
  addSale(1);check(1)
  launch('snapshot')
  const [manual]=copies('manual',1)
  check(1,manual.file)
  addSale(2);check(2)
  console.log('2. Select CANCEL / إلغاء for',manual.id)
  launch('cancel',manual.id)
  check(2);copies('safety',0)
  console.log('PASS cancellation preserved two invoices and six units.')
  console.log('3. Select RESTORE / استعادة for',manual.id,'then OK.')
  launch('restore',manual.id)
  check(1)
  const [safety]=copies('safety',1)
  check(2,safety.file)
  console.log('PASS manual restore: one invoice, eight units. Safety copy verified.')
  console.log('4. Select RESTORE / استعادة for safety copy',safety.id,'then OK.')
  launch('undo',safety.id)
  check(2)
  const second=copies('safety',2).find(x=>x.id!==safety.id)
  check(1,second.file)
  launch('verify')
  check(2)
  assert.equal(copies('manual',1)[0].id,manual.id)
  assert.ok(copies('safety',2).some(x=>x.id===safety.id))
  console.log('PASS safety restore and restart: two paid invoices, six units, 5000 minor units received.')
  guard()
  fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:250})
  console.log('PASS Aura POS Windows restoration drill')
}
function watchDialogs(dialog,step,id,trace){
  const show=dialog.showMessageBox.bind(dialog)
  dialog.showMessageBox=async (...args)=>{
    const opts=args.at(-1)
    if(opts?.type!=='warning' || !['cancel','restore','undo'].includes(step))return show(...args)
    const expected=step==='cancel'?0:1
    if(opts.buttons?.length!==2 || opts.cancelId!==0 || !opts.buttons[0].startsWith('Cancel') ||
       !opts.buttons[1].startsWith('Restore') || !id || !opts.detail?.includes(id)){
      trace('Unexpected confirmation; refused')
      throw Error('Unexpected confirmation')
    }
    const instruction=expected===0?'CLICK CANCEL / اضغط إلغاء':step==='restore'?'RESTORE MANUAL / استعادة النسخة اليدوية':'RESTORE SAFETY / استعادة نسخة الأمان'
    trace('Opening native prompt: '+instruction)
    const answer=await show(...args.slice(0,-1),{...opts,title:'AURA TEST | '+instruction,message:instruction+'\n'+opts.message})
    trace('Native response '+answer.response+' ('+(opts.buttons[answer.response]||'unknown')+')')
    if(answer.response!==expected){
      trace('Wrong choice for '+step+'; stopping before replacement')
      throw Error('Wrong drill choice')
    }
    return answer
  }
}
function electronMain(){
  const {app,dialog}=require('electron')
  const step=process.env.AURA_DRILL_STEP
  const id=process.env.AURA_DRILL_ID
  guard()
  assert.ok(['setup','snapshot','cancel','restore','undo','verify'].includes(step))
  const trace=msg=>{
    fs.appendFileSync(join(root,step+'.log'),msg+'\n')
    console.log('[drill '+step+'] '+msg)
  }
  trace('Started')
  watchDialogs(dialog,step,id,trace)
  app.on('before-quit',()=>trace('Quit requested'))
  assert.equal(fs.existsSync(live),step!=='setup')
  app.setPath('userData',profile)
  app.setPath('sessionData',profile)
  function fail(err){trace('Failed: '+err.message);console.error(err);app.exit(1)}
  setTimeout(()=>fail(Error('Drill timed out')),150000).unref()
  app.once('browser-window-created',(_,win)=>{
    const wc=win.webContents
    win.on('close',()=>trace('Window close requested'))
    wc.on('render-process-gone',(_,d)=>trace('Renderer stopped: '+d.reason))
    wc.on('did-fail-load',(_,code)=>trace('Load failed: '+code))
    wc.once('did-finish-load',async()=>{
      try{
        guard()
        assert.equal(app.getPath('userData'),profile)
        assert.equal(wc.getURL().split('#')[0],pathToFileURL(resolve('out/renderer/index.html')).href)
        regular(live)
        const caption='AURA TEST ONLY | '+step+' | '+username
        win.on('page-title-updated',event=>event.preventDefault())
        win.setTitle(caption)
        const args=JSON.stringify({step,id,username,password:token})
        trace('Testing bridge')
        const result=await wc.executeJavaScript('('+exercise.toString()+')('+args+')')
        if(step==='restore'||step==='undo')return // main quits after native status dialog
        assert.equal(result,'ok')
        fs.writeFileSync(receipt(step),'ok',{flag:'wx'})
        trace('Verified '+step)
        app.quit()
      }catch(err){fail(err)}
    })
  })
  import(pathToFileURL(main).href).catch(fail)
}
async function exercise({step,id,username,password}){
  const a=window.auraBackup, setup=window.auraSetup
  function requireOK(result,label){
    if(!result?.ok)throw Error(label+' '+result?.code)
    return result.data
  }
  if((await a.listBackups()).code!=='FORBIDDEN')throw Error('Expected locked startup')
  const state=await setup.getStartupState()
  if(!state.ok||state.state.screen!==(step==='setup'?'setup':'login'))throw Error('Unexpected startup screen')
  if(step==='setup'){
    requireOK(await setup.completeSetup({username,password,displayName:'Drill Owner',storeNameAr:'متجر اختبار',
      storeNameEn:'Disposable drill',currency:'EGP',phone:'',address:'',taxNumber:''}),'setup')
    return 'ok'
  }
  requireOK(await a.unlock(username,password),'unlock fixture')
  if(step==='snapshot')requireOK(await a.createManualBackup(),'snapshot')
  else if(step==='verify'){
    const all=requireOK(await a.listBackups(),'final list')
    for(const item of all.filter(b=>['manual','safety'].includes(b.kind)))
      requireOK(await a.previewRestore(item.id),'final validation')
    if(all.filter(b=>b.kind==='safety').length!==2 || all.filter(b=>b.kind==='manual').length!==1)
      throw Error('Missing backups after restart')
  } else {
    if(!['cancel','restore','undo'].includes(step))throw Error('Unexpected step')
    const preview=requireOK(await a.previewRestore(id),'preview')
    if(preview.backup.id!==id || preview.backup.kind!==(step==='undo'?'safety':'manual'))
      throw Error('Unexpected backup')
    const result=await a.restoreBackup({backupId:id,confirmed:true})
    if(step==='cancel'){
      if(result.code!=='CANCELLED')throw Error('Cancellation expected, received '+(result.code||'unexpected success'))
    } else requireOK(result,'restore')
  }
  return 'ok'
}
if(child)electronMain()
else try{run()}catch(err){console.error('STOP. Temporary drill retained:',root);console.error(err);process.exitCode=1}
