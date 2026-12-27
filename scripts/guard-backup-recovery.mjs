// Apply from project root while Aura POS is closed. Only edit TypeScript source.
import { readFileSync, writeFileSync, mkdtempSync, lstatSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
const changes = []
function guard(name, anchor, count, line) {
  const file = join('src','main','backup',name+'.ts')
  if (!lstatSync(file).isFile()) throw Error('Unexpected file '+file)
  const original = readFileSync(file,'utf8')
  const nl = original.includes('\r\n') ? '\r\n' : '\n'
  const lines = original.split(nl)
  const matches = lines.flatMap((s,i)=>anchor.test(s)?[i]:[])
  if (matches.length!==count) throw Error('Review changed source in '+file+' before applying.')
  for (const i of matches.reverse()) {
    if (lines[i-1]?.trim()===line) continue
    lines.splice(i,0,lines[i].match(/^\s*/)[0]+line)
  }
  const text = lines.join(nl)
  if (text!==original) changes.push({name,file,original,text})
}
guard('backupRestore',/if\s*\(!absent\(retentionLock\)\)/,3,
  "if (!absent(join(recovery, 'upgrade-state.json'))) stop('RECOVERY_REQUIRED')")
guard('backupRetention',/if\s*\(!absent\(paths\.restoreState\)/,1,
  "if (!absent(join(dirname(paths.restoreState), 'upgrade-state.json'))) throw new Error('RECOVERY_REQUIRED')")
guard('backupScheduler',/return !!lstatSync\(paths\.restoreState,/,1,
  "if (lstatSync(join(recovery, 'upgrade-state.json'), { throwIfNoEntry: false })) return true")
guard('startupRecovery',/if\s*\(!present\(paths\.restoreState\)\)/,1,
  "if (present(join(recovery, 'upgrade-state.json')) && (pending.length || present(paths.restoreState))) block('RECOVERY_BUSY')")
if (!changes.length) console.log('Recovery guards already installed.')
else {
  const saved = mkdtempSync(join(tmpdir(),'aura-before-guards-'))
  console.log('Original source copies:',saved)
  for (const c of changes) writeFileSync(join(saved,c.name+'.ts'),c.original,{flag:'wx'})
  for (const c of changes) {
    if (readFileSync(c.file,'utf8')!==c.original) throw Error('File changed: '+c.file)
    const tmp = c.file+'.'+randomUUID()+'.tmp'
    writeFileSync(tmp,c.text,{flag:'wx'})
    renameSync(tmp,c.file)
    console.log('Updated',c.file)
  }
}
