import type { AuthResult } from '../shared/auth'
import type { PermissionsResult } from '../shared/authIpc'
import type { AuthService } from './services/authService'
import type { PermissionService } from './services/permissionService'

export type AuthCommand = 'changePassword' | 'login' | 'logout' | 'getSession' | 'lock' | 'unlock' | 'getPermissions'
type Reply = AuthResult | PermissionsResult
const denied = { ok: false, code: 'FORBIDDEN' } as const
const invalid = { ok: false, code: 'INVALID_INPUT' } as const

export function createAuthHandlers(
  auth: AuthService,
  permissions: PermissionService
) {
  // The caller supplies a main-process check bound to this invocation's document.
  return async function handle(
    trusted: () => boolean,
    command: AuthCommand,
    args: readonly unknown[]
  ): Promise<Reply> {
    try {
      if (!trusted()) return denied
      const count = command === 'login' || command === 'unlock' || command === 'changePassword' ? 1 : 0
      if (args.length !== count) return invalid
      let result: Reply
      switch (command) {
        case 'changePassword':
          result = await auth.changePassword(args[0], trusted)
          break
        case 'login':
          // AuthService validates exact credential keys, types and byte limits.
          result = await auth.login(args[0], trusted)
          break
        case 'logout':
          result = await auth.logout()
          break
        case 'getSession':
          result = await auth.getSession()
          break
        case 'lock':
          result = await auth.lock()
          break
        case 'unlock':
          result = await auth.unlock(args[0], trusted)
          break
        case 'getPermissions':
          // A locked or signed-out session has an empty list.
          result = { ok: true, permissions: permissions.list() }
          break
        default:
          return denied
      }
      return trusted() ? result : denied
    } catch {
      return { ok: false, code: 'AUTH_FAILED' }
    }
  }
}
