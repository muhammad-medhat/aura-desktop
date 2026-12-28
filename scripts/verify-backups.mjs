import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, accessSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
const tests = ['schema-version','migration-history','sales-integrity','preload','sandbox','backup-paths','backup-service','backup-validation','backup-validation-recovery','backup-history','backup-retention',
  'backup-restore','startup-recovery','backup-scheduler','pre-upgrade','backup-ipc','backup-e2e']
  .map(name=>'tests/aura-'+name+'.test.mjs')
tests.forEach(file=>accessSync(file))
const root = mkdtempSync(join(tmpdir(),'aura-checks-'))
try {
  const result = spawnSync(process.execPath,['--test','--test-concurrency=2',...tests],{
    stdio:'inherit',env:{...process.env,APPDATA:root,LOCALAPPDATA:root,NO_COLOR:'1',FORCE_COLOR:'0'}
  })
  if (result.error) throw result.error
  if (result.status!==0) process.exitCode=1
} finally { rmSync(root,{recursive:true,force:true,maxRetries:5}) }
const read = file=>readFileSync(file,'utf8')
if (/sandbox\s*:\s*false/.test(read('src/main/index.ts'))) console.warn('REVIEW before release: renderer sandbox disabled.')
if (/electronAPI|exposeInMainWorld\(['"](?:electron|ipcRenderer)['"]/.test(read('src/preload/index.ts')))
  console.warn('REVIEW before release: check generic preload API for unrestricted IPC.')
if (/BackupManager/.test(read('src/renderer/src/main.tsx'))) console.warn('Development backup panel detected. Return to normal startup before release.')
