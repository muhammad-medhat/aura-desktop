// Run from the project root with Node. No live shop data or credentials are required.
const {spawnSync} = require('node:child_process')
const {readdirSync} = require('node:fs')
const path = require('node:path')
const root = path.resolve(__dirname,'..')
const options = process.argv.slice(2)
if (options.length && !(options.length===1 && options[0]==='--skip-native')) {
  throw Error('Usage: node scripts/verify-phase5.cjs [--skip-native]')
}
function run(label,command,args) {
  console.log('\n--- '+label+' ---')
  const env = {...process.env}
  for (const name of ['ELECTRON_RUN_AS_NODE','ELECTRON_RENDERER_URL','AURA_PREVIEW_EDITION']) delete env[name]
  const result = spawnSync(command,args,{cwd:root,env,stdio:'inherit'})
  if(result.error) throw result.error
  if(result.status!==0) throw Error(label+' failed. See output above.')
}
const node=process.execPath
const tests=readdirSync(path.join(root,'tests')).filter(name=>name.endsWith('.test.mjs')).sort()
if(!tests.includes('aura-phase5-standard.test.mjs')||!tests.includes('aura-phase5-pro.test.mjs')) {
  throw Error('Phase 5 test files missing. Extract the whole ZIP into the application root.')
}
if(process.platform==='win32') run('Production build','cmd.exe',['/d','/c','npm run build'])
else run('Production build','npm',['run','build'])
for (const part of ['auth','backup']) {
  run(part+' TypeScript contracts',node,[require.resolve('typescript/bin/tsc'),'-p','tests/tsconfig.'+part+'-contracts.json'])
}
run('Automated tests',node,['--test','--test-concurrency=2',...tests.map(name=>path.join('tests',name))])
if(options.includes('--skip-native')){
  console.log('PASS build, contracts and automated tests. Native Electron checks skipped.')
} else {
  for(const edition of ['standard','pro']){
    run('Native Electron '+edition,node,['scripts/verify-electron-backups.cjs',...(edition==='pro'?['--pro']:[])])
  }
  console.log('PASS Phase 5 verification including Standard and Pro Electron checks.')
}
