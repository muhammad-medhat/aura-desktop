// Step 6.4.7. Run with Node from a checkout with the project dependencies installed.
const { spawnSync } = require('node:child_process')
const { accessSync, readdirSync } = require('node:fs')
const path = require('node:path')
const root = path.resolve(__dirname, '..')
const env = { ...process.env }
for (const key of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL', 'AURA_PREVIEW_EDITION']) {
  delete env[key]
}

function run(label, program, args) {
  console.log('\n--- ' + label + ' ---')
  const result = spawnSync(program, args, { cwd:root, env, stdio:'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) throw Error(label + ' failed. See the output above.')
}

const required = [
  'aura-product-repository', 'aura-category-repository', 'aura-unit-repository', 'aura-catalog-service',
  'aura-catalog-integration', 'aura-permissions', 'aura-session-manager'
].map(name => name + '.test.mjs')
for (const file of [...required, 'catalog-worker.mjs', 'tsconfig.catalog-contracts.json']) {
  accessSync(path.join(root, 'tests', file))
}
const tests = readdirSync(path.join(root, 'tests'))
  .filter(file => file.endsWith('.test.mjs')).sort().map(file => path.join('tests', file))
const win = process.platform === 'win32'
run('Migration history, type checks and production build',
  win ? 'cmd.exe' : 'npm', win ? ['/d','/c','npm run build'] : ['run','build'])
for (const part of ['catalog', 'auth', 'backup']) {
  run(part + ' contracts', process.execPath, [
    require.resolve('typescript/bin/tsc'), '-p', 'tests/tsconfig.' + part + '-contracts.json'
  ])
}
run('Integration and regression tests', process.execPath,
  ['--test', '--test-concurrency=3', ...tests])
console.log('PASS Step 6.4.7 catalog integration and regression checks.')
