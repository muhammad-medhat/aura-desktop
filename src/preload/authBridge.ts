import { contextBridge, ipcRenderer } from 'electron'
import type { IpcRendererEvent } from 'electron'
import { authChannels, permissionNames } from '../shared/authIpc.ts'
import type {
  AuthBridge, AuthFailure, AuthResult, Permission, PermissionsResult, SessionState
} from '../shared/auth'
import { canExposeBridge } from './canExposeBridge'

type Status = SessionState['status']
type Request = Exclude<keyof typeof authChannels, 'sessionChanged'>
const failed = Object.freeze({ ok: false, code: 'AUTH_FAILED' } as const)
const permissions = new Set<string>(permissionNames)

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

// Copy only public properties. Never forward an IPC event or a raw record.
function publicState(value: unknown): SessionState | null {
  if (!object(value)) return null
  if (value.status === 'signedOut') return { status: 'signedOut' }
  if (value.status === 'locked') {
    const { username, reason } = value
    if (typeof username === 'string' &&
        (reason === 'manual' || reason === 'inactivity' || reason === 'system')) {
      return { status: 'locked', username, reason }
    }
    return null
  }
  if (value.status !== 'authenticated' || !object(value.user)) return null
  const { id, username, displayName, role } = value.user
  if (value.mustChangePassword !== undefined && value.mustChangePassword !== true) return null
  const { authenticatedAt, expiresAt } = value
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 ||
      typeof username !== 'string' || typeof displayName !== 'string' ||
      (role !== 'admin' && role !== 'manager' && role !== 'cashier') ||
      typeof authenticatedAt !== 'number' || !Number.isSafeInteger(authenticatedAt) ||
      typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt)) return null
  return { status: 'authenticated', ...(value.mustChangePassword ? { mustChangePassword: true as const } : {}), user: { id, username, displayName, role }, authenticatedAt, expiresAt }
}

function failure(value: unknown): AuthFailure {
  if (!object(value) || value.ok !== false) return failed
  const { code, retryAfterSeconds } = value
  switch (code) {
    case 'THROTTLED':
      return typeof retryAfterSeconds === 'number' && Number.isSafeInteger(retryAfterSeconds) &&
        retryAfterSeconds > 0 ? { ok: false, code, retryAfterSeconds } : failed
    case 'INVALID_INPUT':
    case 'INVALID_CREDENTIALS':
    case 'SESSION_EXPIRED':
    case 'FORBIDDEN':
    case 'BUSY':
      return { ok: false, code }
    default:
      return failed
  }
}

async function request(key: Request, ...args: unknown[]): Promise<unknown> {
  try {
    return await ipcRenderer.invoke(authChannels[key], ...args)
  } catch {
    return failed
  }
}

async function session<S extends Status>(
  key: Exclude<Request, 'getPermissions'>, status: S, ...args: unknown[]
): Promise<AuthResult<Extract<SessionState, { status: S }>>> {
  const result = await request(key, ...args)
  if (!object(result) || result.ok !== true) return failure(result)
  const state = publicState(result.state)
  if (!state || state.status !== status) return failed
  return { ok: true, state: state as Extract<SessionState, { status: S }> }
}

const bridge: AuthBridge = {
  changePassword: input => session('changePassword', 'signedOut', input),
  login: input => session('login', 'authenticated', input),
  logout: () => session('logout', 'signedOut'),
  lock: () => session('lock', 'locked'),
  unlock: password => session('unlock', 'authenticated', password),

  async getSession(): Promise<AuthResult> {
    const result = await request('getSession')
    if (!object(result) || result.ok !== true) return failure(result)
    const state = publicState(result.state)
    return state ? { ok: true, state } : failed
  },

  async getPermissions(): Promise<PermissionsResult> {
    const result = await request('getPermissions')
    if (!object(result) || result.ok !== true) return failure(result)
    const list: unknown = result.permissions
    if (!Array.isArray(list) || !list.every((item): item is Permission =>
      typeof item === 'string' && permissions.has(item))) return failed
    return { ok: true, permissions: Object.freeze([...list]) }
  },

  onSessionChanged(listener) {
    if (typeof listener !== 'function') throw new TypeError('Expected a session listener')
    let active = true
    const receive = (_event: IpcRendererEvent, value: unknown): void => {
      if (!active) return
      listener(publicState(value) ?? { status: 'signedOut' })
    }
    ipcRenderer.on(authChannels.sessionChanged, receive)
    return () => {
      if (!active) return
      active = false
      ipcRenderer.removeListener(authChannels.sessionChanged, receive)
    }
  }
}

if (canExposeBridge()) {
  contextBridge.exposeInMainWorld('auraAuth', Object.freeze(bridge))
}
