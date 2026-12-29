import { createHash } from 'node:crypto'
import type { AuthSession, LockedSession, SessionState } from '../../shared/auth'
import type { AuthRecord, createAuthRepository } from '../database/authRepository'

type Accounts = Pick<ReturnType<typeof createAuthRepository>, 'findActiveById'>
type Listener = (state: SessionState) => void

const IDLE = 30 * 60_000
const LIFETIME = 12 * 60 * 60_000

function stamp(record: AuthRecord): string {
  const { id, username, displayName, role } = record.user
  return createHash('sha256')
    .update(JSON.stringify([id, username, displayName, role, record.passwordHash, record.mustChangePassword]))
    .digest('hex')
}

export function createSessionManager(
  accounts: Accounts,
  tick = () => performance.now()
) {
  const listeners = new Set<Listener>()
  let state: SessionState = Object.freeze({ status: 'signedOut' })
  let revision = Symbol()
  let owner = 0
  let fingerprint = ''
  let end = 0
  let expiresAt = 0
  let idle = 0
  let idleAt = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false

  function schedule(): void {
    clearTimeout(timer)
    if (state.status === 'signedOut') return
    let delay = Math.min(end - tick(), expiresAt - Date.now())
    if (state.status === 'authenticated') {
      delay = Math.min(delay, idle - tick(), idleAt - Date.now())
    }
    timer = setTimeout(() => {
      if (!checkTime()) schedule()
    }, Math.max(1, Math.ceil(delay)))
    timer.unref()
  }

  function publish(next: SessionState): void {
    revision = Symbol()
    state = Object.freeze(next)
    schedule()
    for (const listener of listeners) {
      try {
        listener(state)
      } catch {
        console.error('Session notification failed')
      }
    }
  }

  function logout(): void {
    owner = end = expiresAt = idle = idleAt = 0
    fingerprint = ''
    publish({ status: 'signedOut' })
  }

  function lock(reason: LockedSession['reason'] = 'manual'): void {
    if (state.status !== 'authenticated') {
      revision = Symbol()
      return
    }
    if (tick() >= end || Date.now() >= expiresAt) return logout()
    publish({ status: 'locked', username: state.user.username, reason })
  }

  function checkTime(): boolean {
    if (state.status === 'signedOut') return false
    if (tick() >= end || Date.now() >= expiresAt) {
      logout()
      return true
    }
    if (state.status === 'authenticated' && (tick() >= idle || Date.now() >= idleAt)) {
      lock('inactivity')
      return true
    }
    return false
  }

  function getState(): SessionState {
    checkTime()
    if (state.status !== 'signedOut') {
      try {
        const current = accounts.findActiveById(owner)
        if (!current || stamp(current) !== fingerprint) logout()
        else checkTime()
      } catch (error) {
        logout()
        throw error
      }
    }
    return state
  }

  function activity(): void {
    checkTime()
    if (state.status !== 'authenticated') return
    idle = tick() + IDLE
    idleAt = Date.now() + IDLE
    schedule()
  }

  // Capture before awaiting password verification. Keep this in main only.
  function beginAttempt(): symbol {
    getState()
    revision = Symbol()
    return revision
  }

  // Only the authentication service may supply a verified record.
  function acceptVerified(
    ticket: symbol,
    record: AuthRecord,
    beforeLogin?: () => boolean
  ): AuthSession | null {
    const previous = getState()
    if (disposed || ticket !== revision || previous.status === 'authenticated') return null
    const { id, username, displayName, role } = record.user
    const expected = stamp(record)
    if (previous.status === 'locked' && expected !== fingerprint) return null
    if (previous.status === 'signedOut') {
      const current = accounts.findActiveById(id)
      if (!current || stamp(current) !== expected || ticket !== revision) return null
      if (beforeLogin && !beforeLogin()) return null
    }

    const now = Date.now()
    if (previous.status === 'signedOut') {
      end = tick() + LIFETIME
      expiresAt = now + LIFETIME
    }
    owner = id
    fingerprint = expected
    idle = tick() + IDLE
    idleAt = now + IDLE
    const session: AuthSession = {
      status: 'authenticated',
      ...(record.mustChangePassword ? { mustChangePassword: true as const } : {}),
      user: Object.freeze({ id, username, displayName, role }),
      authenticatedAt: now,
      expiresAt
    }
    publish(session)
    return state === session ? session : null
  }

  function subscribe(listener: Listener): () => void {
    if (disposed) throw new Error('SESSION_MANAGER_DISPOSED')
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }

  function dispose(): void {
    disposed = true
    listeners.clear()
    logout()
  }

  return {
    beginAttempt, acceptVerified, getState, activity, lock,
    logout, invalidate: logout, subscribe, dispose
  }
}

export type SessionManager = ReturnType<typeof createSessionManager>
