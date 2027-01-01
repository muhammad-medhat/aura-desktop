const { execFileSync } = require('node:child_process')
function run(...args) {
  execFileSync(process.execPath,args,{cwd:__dirname,stdio:'inherit'})
}
run(require.resolve('typescript/bin/tsc'),'--noEmit','--strict','--skipLibCheck','--allowImportingTsExtensions',
  '--target','ES2022','--module','ESNext','--moduleResolution','bundler','--types','node','repository.contract.ts')
run('--test','purchase-return-design.test.mjs')
console.log('PASS Step 6.11.1 purchase returns design checks.')
