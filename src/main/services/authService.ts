import { auditedWrite, noteAudit } from './securityAudit.ts'
import type { Identity } from './securityAudit'
import { randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { AuthBridge, AuthResult, AuthSession, LockedSession, SignedOutSession } from '../../shared/auth'
import { createAuthRepository } from '../database/authRepository.ts'
import { passwordIssue } from '../../shared/passwordChange.ts'
import { hashPassword, verifyPassword } from './passwordService.ts'
import { createLoginThrottle } from './loginThrottle.ts'
import { createSessionManager } from './sessionManager.ts'

const dummyHash = 'scrypt$v1$32768$8$3$' +
  randomBytes(16).toString('hex') + '$' + randomBytes(32).toString('hex')

function validPassword(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024 &&
    Buffer.byteLength(value, 'utf8') <= 1024 && !/[\uD800-\uDFFF]/u.test(value)
}

export function createAuthService(db: DatabaseSync) {
  const accounts = createAuthRepository(db)
  const sessions = createSessionManager(accounts)
  const throttle = createLoginThrottle()
  let disposed = false
  let owner: Identity | undefined
  let explicitLogout = false
  sessions.subscribe(state => {
    if (state.status === 'authenticated') {
      if (owner) noteAudit(db, {action:'unlock', actor:state.user})
      owner = state.user
    } else if (state.status === 'locked') {
      const action = state.reason === 'manual' ? 'lockManual' :
        state.reason === 'system' ? 'lockSystem' : 'lockIdle'
      noteAudit(db,{action,actor:owner})
    } else if (owner) {
      noteAudit(db,{ action: explicitLogout ? 'logout' : 'ended', actor:owner })
      owner = undefined
    }
  })

  function failure(action: 'login' | 'unlock' | 'password', code: string, account?: Identity): void {
    const outcome = ['THROTTLED','BUSY','FORBIDDEN','SESSION_EXPIRED'].includes(code) ? 'blocked' : 'failure'
    noteAudit(db, {action, outcome, ...(action === 'login' ? {target:account} : {actor:account})})
  }

  const failed = { ok: false, code: 'AUTH_FAILED' } as const
  const invalid = { ok: false, code: 'INVALID_INPUT' } as const
  const expired = { ok: false, code: 'SESSION_EXPIRED' } as const

  async function attempt(
    password: string,
    username: string | undefined,
    trusted: () => boolean
  ): Promise<AuthResult<AuthSession>> {
    if (disposed) return expired
    const action = username === undefined ? 'unlock' : 'login'
    let subject = username === undefined ? owner : undefined
    try {
      const result = await throttle.run<AuthSession>(async () => {
        const ticket = sessions.beginAttempt()
        const state = sessions.getState()
        let name: string
        if (username === undefined) {
          if (state.status !== 'locked') return expired
          name = state.username
        } else {
          if (state.status !== 'signedOut') return { ok: false, code: 'FORBIDDEN' }
          name = username
        }

        const record = accounts.findActiveByUsername(name)
        subject = record?.user
        const matches = await verifyPassword(password, record?.passwordHash ?? dummyHash)
        if (!trusted()) return { ok: false, code: 'FORBIDDEN' }
        if (!matches || !record) return { ok: false, code: 'INVALID_CREDENTIALS' }

        const session = sessions.acceptVerified(ticket, record, () =>
          auditedWrite(db,{action:'login',actor:record.user},()=>accounts.recordSuccessfulLogin(record))
        )
        return session ? { ok: true, state: session } : expired
      })
      if (!result.ok) failure(action,result.code,subject)
      return result
    } catch {
      failure(action,'AUTH_FAILED',subject)
      return failed
    }
  }

  async function updatePassword(
    input: unknown, trusted: () => boolean
  ): Promise<AuthResult<SignedOutSession>> {
    if (disposed || !trusted()) return expired
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).length !== 2 || !Object.hasOwn(input, 'currentPassword') ||
        !Object.hasOwn(input, 'newPassword')) return invalid
    const { currentPassword, newPassword } = input as Record<string, unknown>
    if (!validPassword(currentPassword) || !validPassword(newPassword)) return invalid
    try {
      const session = sessions.getState()
      if (session.status !== 'authenticated') return expired
      if (passwordIssue(currentPassword, newPassword, session.user.username)) return invalid
      return await throttle.run<SignedOutSession>(async () => {
        const record = accounts.findActiveById(session.user.id)
        if (!record || sessions.getState() !== session) return expired
        const matches = await verifyPassword(currentPassword, record.passwordHash)
        if (!trusted() || sessions.getState() !== session) return expired
        if (!matches) return { ok: false, code: 'INVALID_CREDENTIALS' }
        const hash = await hashPassword(newPassword)
        // The immutable session object changes even after a lock followed by unlock.
        if (!trusted() || sessions.getState() !== session) return expired
        if (!accounts.replacePassword(record, hash)) {
          sessions.invalidate()
          return expired
        }
        sessions.invalidate()
        return { ok: true, state: { status: 'signedOut' } }
      })
    } catch {
      return failed
    }
  }

  async function changePassword(input: unknown, trusted: () => boolean): Promise<AuthResult<SignedOutSession>> {
    const actor = owner
    const result = await updatePassword(input,trusted)
    if (!result.ok) failure('password',result.code,actor)
    return result
  }

  async function login(input: unknown, trusted: () => boolean = () => true): Promise<AuthResult<AuthSession>> {
    function reject() {
      failure('login','INVALID_INPUT')
      return invalid
    }
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).length !== 2 || !Object.prototype.hasOwnProperty.call(input, 'username') ||
        !Object.prototype.hasOwnProperty.call(input, 'password')) return reject()

    const { username, password } = input as Record<string, unknown>
    if (typeof username !== 'string' || !username.trim() || username.length > 100 ||
        /[\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(username) ||
        !validPassword(password)) return reject()

    return attempt(password, username.trim(), trusted)
  }

  async function unlock(password: unknown, trusted: () => boolean = () => true): Promise<AuthResult<AuthSession>> {
    if (validPassword(password)) return attempt(password, undefined, trusted)
    failure('unlock','INVALID_INPUT',owner)
    return invalid
  }

  async function getSession(): Promise<AuthResult> {
    try {
      return { ok: true, state: sessions.getState() }
    } catch {
      return failed
    }
  }

  async function lock(): Promise<AuthResult<LockedSession>> {
    try {
      sessions.lock()
      const state = sessions.getState()
      return state.status === 'locked' ? { ok: true, state } : expired
    } catch {
      return failed
    }
  }

  const logout: AuthBridge['logout'] = async () => {
    explicitLogout = true
    try { sessions.logout() } finally { explicitLogout = false }
    return { ok: true, state: { status: 'signedOut' } }
  }

  // Main process only. IPC must expose only the approved bridge methods.
  return {
    login, unlock, getSession, lock, logout, changePassword,
    onSessionChanged: sessions.subscribe,
    getStateForAuthorization: sessions.getState,
    activity: sessions.activity,
    systemLock: () => sessions.lock('system'),
    invalidate: sessions.invalidate,
    dispose() {
      disposed = true
      sessions.dispose()
    }
  }
}

export type AuthService = ReturnType<typeof createAuthService>
