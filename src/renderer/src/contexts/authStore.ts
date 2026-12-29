import type {
  AuthBridge, AuthFailure, AuthResult, AuthSession, LockedSession, LoginCredentials,
  PasswordChange, Permission, SessionState, SignedOutSession
} from '../../../shared/auth'

type Operation = 'changePassword' | 'login' | 'unlock' | 'lock' | 'logout'
type Snapshot = {
  readonly passwordChanged: boolean
  readonly status: SessionState['status'] | 'loading' | 'error'
  readonly session: SessionState | null
  readonly permissions: readonly Permission[]
  readonly error: AuthFailure | null
  readonly pending: Operation | null
}

const empty: readonly Permission[] = Object.freeze([])
const failed = Object.freeze({ ok: false, code: 'AUTH_FAILED' } as const)
const expired = Object.freeze({ ok: false, code: 'SESSION_EXPIRED' } as const)
const initial: Snapshot = Object.freeze({
  passwordChanged: false, status: 'loading', session: null, permissions: empty, error: null, pending: null
})

// One store per mounted provider. Never persist credentials or cache authorization.
export function createAuthStore(bridge: AuthBridge) {
  const listeners = new Set<() => void>()
  let snapshot = initial
  let running = false
  let eventSync: Promise<void> = Promise.resolve()
  let revision = 0
  let operation = 0
  let lifecycle = 0
  let unsubscribe: (() => void) | undefined

  function update(patch: Partial<Snapshot>): void {
    snapshot = Object.freeze({ ...snapshot, ...patch })
    for (const notify of listeners) notify()
  }

  function fail(error: AuthFailure): void {
    update({ status: 'error', session: null, permissions: empty, error })
  }

  // Only the latest session/request may publish its permissions.
  async function sync(incoming?: SessionState): Promise<void> {
    const id = ++revision
    try {
      let state = incoming
      if (!state) {
        update({ status: 'loading', session: null, permissions: empty, error: null })
        const result = await bridge.getSession()
        if (id !== revision) return
        if (!result.ok) return fail(result)
        state = result.state
      }
      if (state.status !== 'authenticated') {
        update({ status: state.status, session: state, permissions: empty, error: null })
        return
      }

      update({ status: 'loading', session: null, permissions: empty, error: null })
      if (state.mustChangePassword) {
        update({ status: 'authenticated', session: state, permissions: empty, error: null })
        return
      }
      const result = await bridge.getPermissions()
      if (id !== revision) return
      if (!result.ok) return fail(result)
      // The main process returns no rights after a lock or invalidation.
      if (result.permissions.length === 0) return fail(expired)
      update({
        status: 'authenticated',
        session: state,
        permissions: Object.freeze([...result.permissions]),
        error: null
      })
    } catch {
      if (id === revision) fail(failed)
    }
  }

  function connect(): void {
    const generation = ++lifecycle
    try {
      unsubscribe = bridge.onSessionChanged(state => {
        if (!running || generation !== lifecycle) return
        if (state.status === 'authenticated' &&
            (snapshot.pending === 'logout' || snapshot.pending === 'lock')) return
        if (state.status !== 'authenticated' &&
            (snapshot.pending === 'login' || snapshot.pending === 'unlock')) {
          operation++
          update({ pending: null })
        }
        eventSync = sync(state)
      })
    } catch {
      fail(failed)
    }
  }

  async function refresh(): Promise<void> {
    if (!running || snapshot.pending) return
    if (!unsubscribe) connect()
    if (unsubscribe) await sync()
  }

  function start(): () => void {
    running = true
    void refresh()
    return () => {
      running = false
      lifecycle++
      operation++
      revision++
      unsubscribe?.()
      unsubscribe = undefined
      snapshot = initial
    }
  }

  async function run<T extends SessionState>(
    action: Operation,
    invoke: () => Promise<AuthResult<T>>
  ): Promise<AuthResult<T>> {
    if (!running || !unsubscribe) return failed
    const pending = snapshot.pending
    const revoke = action === 'logout' || action === 'lock'
    if (pending && !(revoke && (pending === 'login' || pending === 'unlock' || pending === 'changePassword'))) {
      return { ok: false, code: 'BUSY' }
    }
    const required = action === 'changePassword' ? 'authenticated' :
      action === 'login' ? 'signedOut' : 'locked'
    if (!revoke && snapshot.status !== required) {
      return { ok: false, code: 'FORBIDDEN' }
    }

    const id = ++operation
    const version = ++revision
    update(revoke ? { ...initial, pending: action } : { pending: action, error: null, passwordChanged: false })
    try {
      const result = await invoke()
      if (id !== operation) return expired
      if (result.ok) {
        if (revision === version) await sync(result.state)
        else await eventSync
        if (id !== operation) return expired
        if (snapshot.status === 'error') return snapshot.error ?? failed
        if (snapshot.status !== result.state.status) return expired
        if (action === 'changePassword') update({ passwordChanged: true })
      } else if (revision === version) {
        if (revoke || result.code === 'AUTH_FAILED') fail(result)
        else if (result.code === 'SESSION_EXPIRED' || result.code === 'FORBIDDEN') await sync()
        else update({ error: result })
      }
      return id === operation ? result : expired
    } catch {
      if (id !== operation) return expired
      if (revision === version) fail(failed)
      return failed
    } finally {
      if (id === operation) update({ pending: null })
    }
  }

  const actions = {
    changePassword: (input: PasswordChange) =>
      run<SignedOutSession>('changePassword', () => bridge.changePassword(input)),
    login: (input: LoginCredentials) => run<AuthSession>('login', () => bridge.login(input)),
    logout: () => run<SignedOutSession>('logout', () => bridge.logout()),
    lock: () => run<LockedSession>('lock', () => bridge.lock()),
    unlock: (password: string) => run<AuthSession>('unlock', () => bridge.unlock(password)),
    refresh,
    clearError() {
      if (snapshot.status !== 'error') update({ error: null })
    },
    can: (key: Permission) => snapshot.status === 'authenticated' && snapshot.permissions.includes(key)
  }

  return {
    start, actions,
    getSnapshot: () => snapshot,
    subscribe(notify: () => void) {
      listeners.add(notify)
      return () => { listeners.delete(notify) }
    }
  }
}
