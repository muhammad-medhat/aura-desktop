// Reuse the existing runner for schema checks, builds, contracts and all tests.
const { accessSync } = require('node:fs')
const { join } = require('node:path')
const { execFileSync } = require('node:child_process')
const root = join(__dirname, '..')
for (const name of ['lookup', 'quote', 'post', 'refunds', 'history', 'service', 'integration']) {
  accessSync(join(root, 'tests', 'aura-purchase-return-' + name + '.test.mjs'))
}
accessSync(join(root, 'tests', 'purchase-return-worker.mjs'))
function run(...args) {
  execFileSync(process.execPath, args, { cwd: root, stdio: 'inherit' })
}
run('docs/purchase-returns/verify.cjs')
run('scripts/verify-purchases.cjs')
console.log('PASS Step 6.11.8 purchase returns and supplier refunds integration and regression checks.')
