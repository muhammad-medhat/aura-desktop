// Reuse the existing runner for schema checks, builds, contracts and all tests.
const { accessSync } = require('node:fs')
const { join } = require('node:path')
const { execFileSync } = require('node:child_process')
const root = join(__dirname, '..')
for (const name of ['repository', 'reads', 'service', 'integration']) {
  accessSync(join(root, 'tests', 'aura-customer-' + name + '.test.mjs'))
}
accessSync(join(root, 'tests', 'customer-worker.mjs'))
function run(...args) {
  execFileSync(process.execPath, args, { cwd: root, stdio: 'inherit' })
}
run('--test', 'docs/customers/customer-design.test.mjs')
run(require.resolve('typescript/bin/tsc'), '--noEmit', '--strict', '--skipLibCheck',
  '--target', 'ES2022', '--module', 'ESNext', '--moduleResolution', 'bundler',
  '--types', 'node', 'docs/customers/repository.contract.ts')
run('scripts/verify-inventory.cjs')
console.log('PASS Step 6.6.8 customer integration and regression checks.')
