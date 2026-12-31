// Reuse the existing runner for schema checks, builds, contracts and all tests.
const { accessSync } = require('node:fs')
const { join } = require('node:path')
const { execFileSync } = require('node:child_process')
const root = join(__dirname, '..')
for (const name of ['repository', 'reads', 'updates', 'status', 'finance', 'service', 'integration']) {
  accessSync(join(root, 'tests', 'aura-supplier-' + name + '.test.mjs'))
}
accessSync(join(root, 'tests', 'supplier-worker.mjs'))
function run(...args) {
  execFileSync(process.execPath, args, { cwd: root, stdio: 'inherit' })
}
run('docs/suppliers/verify.cjs')
run('scripts/verify-returns.cjs')
console.log('PASS Step 6.9.8 supplier integration and regression checks.')
