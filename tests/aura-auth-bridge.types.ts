import '../src/renderer/src/auth-api'
import type { Permission, AuthBridge, SessionState } from '../src/shared/auth'
import type { Permission as MainPermission } from '../src/main/services/permissionService'

type Assert<T extends true> = T
export type AllActions = Assert<[MainPermission] extends [Permission] ? true : false>
export type NoExtraActions = Assert<[Permission] extends [MainPermission] ? true : false>

export async function checkReactTypes() {
  const bridge: AuthBridge = window.auraAuth
  const result = await bridge.login({ username: 'fixture', password: 'fixture' })
  if (result.ok) {
    result.state.user.role
    // @ts-expect-error No password hash in the public profile
    result.state.user.passwordHash
  } else if (result.code === 'THROTTLED') result.retryAfterSeconds.toFixed()
  const rights = await bridge.getPermissions()
  if (rights.ok) {
    rights.permissions.includes('sales.create')
    // @ts-expect-error Wrong action name
    rights.permissions.includes('sales.fake')
    // @ts-expect-error Read-only public snapshot
    rights.permissions.push('users.manage')
  }
  const stop: () => void = bridge.onSessionChanged((state: SessionState) => {
    if (state.status === 'locked') state.reason
    if (state.status === 'authenticated') state.user.id
  })
  stop()
  // @ts-expect-error No role assignment from React
  bridge.login({ username: 'fixture', password: 'fixture', role: 'admin' })
  // @ts-expect-error No raw IPC
  bridge.invoke('anything')
  // @ts-expect-error No bridge replacement
  window.auraAuth = bridge
}
