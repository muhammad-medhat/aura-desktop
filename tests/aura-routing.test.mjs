import test from 'node:test'
import assert from 'node:assert/strict'
import { createPolicy } from '../src/main/editionPolicy.ts'
import { createPermissionService } from '../src/main/services/permissionService.ts'
import { allowedPages, resolvePage } from '../src/renderer/src/routing/routes.ts'

const now = 1000
function identity(role, edition = 'standard') {
  const policy = createPolicy(false, edition)
  const session = {
    status: 'authenticated', authenticatedAt: 900, expiresAt: 1100,
    user: { role, id: 1, username: 'fixture', displayName: 'Fixture' }
  }
  const access = createPermissionService({ getStateForAuthorization: () => session }, policy)
  return { status: session.status, session, permissions: access.list() }
}
const all = ['dashboard', 'pos', 'products', 'inventory', 'invoices', 'reports', 'settings']
const expected = { admin: all, manager: all.slice(0, -1), cashier: ['dashboard', 'pos', 'invoices'] }
for (const edition of ['standard', 'pro']) {
  for (const [role, pages] of Object.entries(expected)) {
    test(edition + ' ' + role + ' sidebar and direct routes agree with main', () => {
      const policy = createPolicy(false, edition)
      const ids = allowedPages(identity(role, edition), key => policy.info.features[key], now)
      assert.deepEqual(ids, pages)
      assert.equal(resolvePage('', ids).page, 'dashboard')
      for (const id of all) {
        const route = resolvePage('#/' + id, ids)
        if (pages.includes(id)) assert.deepEqual(route, { kind: 'page', page: id })
        else assert.deepEqual(route, { kind: 'denied', home: 'dashboard' })
      }
    })
  }
}

test('no pages while loading, signed out, locked or in error even with stale permissions', () => {
  const user = identity('admin')
  for (const status of ['loading', 'signedOut', 'locked', 'error']) {
    assert.deepEqual(allowedPages({ ...user, status }, () => true, now), [])
    assert.deepEqual(allowedPages({ ...user, session: { status } }, () => true, now), [])
  }
})
test('expired or missing sessions fail closed', () => {
  const user = identity('admin')
  assert.deepEqual(allowedPages(user, () => true, 1100), [])
  for (const session of [null, { ...user.session, expiresAt: NaN }, { ...user.session, user: null }]) {
    assert.deepEqual(allowedPages({ ...user, session }, () => true, now), [])
  }
})
test('revoked permission or disabled feature immediately blocks a previously allowed route', () => {
  const user = identity('admin')
  const route = (auth, enabled = () => true) => resolvePage('#/settings', allowedPages(auth, enabled, now))
  assert.equal(route(user).kind, 'page')
  assert.equal(route(user, key => key !== 'settings').kind, 'denied')
  assert.equal(route(identity('manager')).kind, 'denied')
  assert.equal(route({ ...user, permissions: [] }).kind, 'empty')
})
test('landing and recovery use the first authorized page only', () => {
  const ids = allowedPages(identity('cashier'), key => key === 'sales', now)
  assert.deepEqual(resolvePage('#/', ids), { kind: 'page', page: 'pos' })
  assert.deepEqual(resolvePage('#/dashboard', ids), { kind: 'denied', home: 'pos' })
  assert.deepEqual(resolvePage('', []), { kind: 'empty' })
})
test('unrecognized fragments cannot select components or redirect outside the app', () => {
  for (const hash of ['#/__proto__', '#/constructor', '#/Settings', '#/settings?x', '#/../settings',
    '#/%73ettings', '#//example.org', '#/setup', '#/login', '#/reports/']) {
    assert.deepEqual(resolvePage(hash, all), { kind: 'unknown', home: 'dashboard' })
  }
})

test('temporary credentials deny direct routes even if permissions are stale',()=>{
  const a=identity('manager')
  a.session.mustChangePassword=true
  assert.deepEqual(allowedPages(a,()=>true,now),[])
})
