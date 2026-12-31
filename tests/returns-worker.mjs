// Test-only worker. Each contender owns its SQLite connection and login.
// Park just after the first authorization, before BEGIN IMMEDIATE.
import { workerData, parentPort } from 'node:worker_threads'
import { DatabaseSync } from 'node:sqlite'
import { createAuthService } from '../src/main/services/authService.ts'
import { createPermissionService } from '../src/main/services/permissionService.ts'
import { createReturnsService } from '../src/main/services/returnsService.ts'
import { createPolicy } from '../src/main/editionPolicy.ts'

const { file, username, password, gate, input, method, edition } = workerData
const db = new DatabaseSync(file)
db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000')
const auth = createAuthService(db)
try {
  const login = await auth.login({ username, password })
  if (!login.ok) throw Error('Temporary account login failed')
  const permissions = createPermissionService(auth, createPolicy(edition==='standard',edition))
  const checks = []
  const returns = createReturnsService(db, {
    ...permissions,
    requirePermission(key) {
      checks.push(db.isTransaction)
      const actor = permissions.requirePermission(key)
      if (checks.length === 1) {
        parentPort.postMessage('ready')
        if (Atomics.wait(gate, 0, 0, 30000) === 'timed-out') throw Error('Start gate timed out')
      }
      return actor
    }
  })
  if (method!=='postReturn' && method!=='postRefund') throw Error('Unexpected operation')
  const result = returns[method](input)
  if (db.isTransaction) throw Error('Worker leaked a transaction')
  parentPort.postMessage({ result, checks })
} finally {
  auth.dispose()
  db.close()
}
