// Reuse the existing runner for schema checks, builds, contracts and all tests.
const { accessSync } = require('node:fs')
const { join } = require('node:path')
const { execFileSync } = require('node:child_process')
const root = join(__dirname, '..')
for (const name of ['draft', 'pricing', 'invoice', 'payments', 'history', 'service', 'integration']) {
  accessSync(join(root, 'tests', 'aura-purchase-' + name + '.test.mjs'))
}
accessSync(join(root, 'tests', 'purchase-worker.mjs'))
function run(...args) {
  execFileSync(process.execPath, args, { cwd: root, stdio: 'inherit' })
}
run('docs/purchases/verify.cjs')
run('tests/purchase-posting-race.mjs')
run('tests/purchase-payment-race.mjs')
run('scripts/verify-suppliers.cjs')
console.log('PASS Step 6.10.8 purchase integration and regression checks.')
