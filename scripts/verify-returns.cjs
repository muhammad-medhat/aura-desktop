// Reuse the existing runner for schema checks, builds, contracts and all tests.
const { accessSync } = require('node:fs')
const { join } = require('node:path')
const { execFileSync } = require('node:child_process')
const root = join(__dirname, '..')
for (const name of ['repository', 'service', 'integration']) {
  accessSync(join(root, 'tests', 'aura-returns-' + name + '.test.mjs'))
}
accessSync(join(root, 'tests', 'returns-worker.mjs'))
function run(...args) {
  execFileSync(process.execPath, args, { cwd: root, stdio: 'inherit' })
}
run('docs/returns/verify.cjs')
run('scripts/verify-sales.cjs')
console.log('PASS Step 6.8.8 returns and refunds integration and regression checks.')
