// Reuse the existing runner for schema checks, builds, contracts and all tests.
const { accessSync } = require('node:fs')
const { join } = require('node:path')
const { execFileSync } = require('node:child_process')
const root = join(__dirname, '..')
for (const name of ['categories', 'recording', 'void', 'summary', 'history', 'service', 'integration']) {
  accessSync(join(root, 'tests', 'aura-expense-' + name + '.test.mjs'))
}
accessSync(join(root, 'tests', 'expense-worker.mjs'))
accessSync(join(root, 'tests', 'expense-void-worker.mjs'))
function run(...args) {
  execFileSync(process.execPath, args, { cwd: root, stdio: 'inherit' })
}
run('docs/expenses/verify.cjs')
run('scripts/verify-purchase-returns.cjs')
console.log('PASS Step 6.12.8 expense integration and regression checks.')
