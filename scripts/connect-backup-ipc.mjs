// Run from the project root after extraction. Only known insertion points are edited.
import { readFileSync, writeFileSync, mkdtempSync, renameSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'

const read = path => readFileSync(path,'utf8')
for (const name of ['src/main/backup/backupIpc.ts','src/preload/backupBridge.ts',
  'src/shared/backupApi.d.ts','src/renderer/src/backup-api.d.ts']) read(name)

const mode=process.argv[2]
if (process.argv.length>3 || (mode && !['--dev-panel','--normal'].includes(mode))) {
  throw new Error('Expected no option, --dev-panel or --normal')
}
const changes=[]
function update(file,edits) {
  const original=read(file)
  const nl=original.includes('\r\n')?'\r\n':'\n'
  let text=original
  for(const [anchor,addition,already] of edits) {
    if(already.test(text)) continue
    const matches=[...text.matchAll(anchor)]
    if(matches.length!==1) throw new Error('Check '+file+' manually. Expected one match for '+anchor)
    const match=matches[0]
    const end=match.index+match[0].length
    text=text.slice(0,end)+nl+addition+text.slice(end)
  }
  if (text!==original) changes.push({file,original,text})
}
update('src/main/index.ts',[
  [/^[ \t]*import[ \t]*\{[ \t]*registerSetupIpc[ \t]*\}[ \t]*from[ \t]*['"]\.\/setupIpc['"];?[ \t]*$/gm,
   "import { registerBackupIpc } from './backup/backupIpc'",/import\s*\{\s*registerBackupIpc\s*\}\s*from\s*['"]\.\/backup\/backupIpc['"]/],
  [/^[ \t]*registerSetupIpc\(mainWindow,\s*db\);?[ \t]*$/gm,
   '  registerBackupIpc(mainWindow, db)',/^[ \t]*registerBackupIpc\(mainWindow,\s*db\)/m]
])
update('src/preload/index.ts',[
  [/^[ \t]*import[ \t]+['"]\.\/setupBridge['"];?[ \t]*$/gm,
    "import './backupBridge'",/^[ \t]*import\s+['"]\.\/backupBridge['"]/m]
])
update('src/main/backup/installBackupScheduler.ts',[
  [/^let installed = false;?[ \t]*$/gm,'export let backupScheduler: ReturnType<typeof createBackupScheduler> | undefined',
    /^export let backupScheduler:/m],
  [/^[ \t]*scheduler\.start\(\);?[ \t]*$/gm,'  backupScheduler = scheduler',/^[ \t]*backupScheduler = scheduler/m]
])
if(mode) {
  const file='src/renderer/src/main.tsx'
  const original=read(file)
  const nl=original.includes('\r\n')?'\r\n':'\n'
  const devImport="import BackupManager from './features/backups/BackupManager' // aura-backup-dev"
  const devView="{import.meta.env.DEV ? <BackupManager /> : <App />}"
  let text=original
  if (mode==='--dev-panel' && !text.includes(devView)) {
    if (!/\bLanguageProvider\b/.test(text) || text.includes('BackupManager') ||
        (text.match(/^[ \t]*<App \/>[ \t]*$/gm)??[]).length!==1) {
      throw new Error('Review main.tsx manually. Expected one <App /> and LanguageProvider.')
    }
    text=devImport+nl+text.replace(/^(\s*)<App \/>([ \t]*)$/m,(_,left,right)=>left+devView+right)
  }
  if (mode==='--normal' && text.includes(devImport)) {
    if (!text.includes(devView)) throw new Error('Review customized preview in main.tsx manually.')
    text=text.replace(devImport+nl,'').replace(devView,'<App />')
  }
  if(text!==original) changes.push({file,original,text})
}
if(!changes.length) console.log('Backup IPC already connected.')
else {
  const backup=mkdtempSync(join(tmpdir(),'aura-source-'))
  console.log('Original source copies:',backup)
  for(const {file,original} of changes){
    const saved=join(backup,file)
    mkdirSync(dirname(saved),{recursive:true})
    writeFileSync(saved,original,{flag:'wx'})
  }
  for(const {file,text,original} of changes){
    if(read(file)!==original) throw new Error('File changed during installation: '+file)
    const tmp=file+'.'+randomUUID()+'.tmp'
    writeFileSync(tmp,text,{flag:'wx'})
    renameSync(tmp,file)
    console.log('Connected',file)
  }
}
