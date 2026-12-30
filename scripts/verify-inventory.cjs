// Reuse the existing runner for schema checks, builds, contracts and all tests.
const { accessSync } = require('node:fs')
const { join } = require('node:path')
const { execFileSync } = require('node:child_process')
const root = join(__dirname, '..')
for (const name of ['repository', 'service', 'integration']) {
  accessSync(join(root, 'tests', 'aura-inventory-' + name + '.test.mjs'))
}
accessSync(join(root, 'tests', 'inventory-worker.mjs'))
function run(...args) {
  execFileSync(process.execPath, args, { cwd: root, stdio: 'inherit' })
}
run('--test', 'docs/inventory/ledger-design.test.mjs')
run(require.resolve('typescript/bin/tsc'), '--noEmit', '--strict', '--skipLibCheck',
  '--target', 'ES2022', '--module', 'ESNext', '--moduleResolution', 'bundler',
  '--types', 'node', 'docs/inventory/repository.contract.ts')
run('scripts/verify-catalog.cjs')
console.log('PASS Step 6.5.8 inventory integration and regression checks.')
