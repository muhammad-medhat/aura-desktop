import type { PermissionsResult } from './authIpc'
export type { Permission, PermissionsResult } from './authIpc'

export type UserRole = 'admin' | 'manager' | 'cashier'

export interface LoginCredentials {
  readonly username: string
  readonly password: string
}

export interface AuthenticatedUser {
  readonly id: number
  readonly username: string
  readonly displayName: string
  readonly role: UserRole
}

// Public session data only. Times are Unix milliseconds.
export interface AuthSession {
  readonly status: 'authenticated'
  readonly user: AuthenticatedUser
  readonly mustChangePassword?: true
  readonly authenticatedAt: number
  readonly expiresAt: number
}

export interface LockedSession {
  readonly status: 'locked'
  readonly username: string
  readonly reason: 'manual' | 'inactivity' | 'system'
}

export interface SignedOutSession {
  readonly status: 'signedOut'
}

export type SessionState = AuthSession | LockedSession | SignedOutSession

export type AuthFailure =
  | {
      readonly ok: false
      readonly code: 'THROTTLED'
      readonly retryAfterSeconds: number
    }
  | {
      readonly ok: false
      readonly code:
        | 'INVALID_INPUT'
        | 'INVALID_CREDENTIALS'
        | 'SESSION_EXPIRED'
        | 'FORBIDDEN'
        | 'BUSY'
        | 'AUTH_FAILED'
    }

export type AuthErrorCode = AuthFailure['code']

export type AuthResult<T extends SessionState = SessionState> =
  | { readonly ok: true; readonly state: T }
  | AuthFailure

export interface PasswordChange {
  readonly currentPassword: string
  readonly newPassword: string
}

export interface AuthBridge {
  changePassword(input: PasswordChange): Promise<AuthResult<SignedOutSession>>
  login(input: LoginCredentials): Promise<AuthResult<AuthSession>>
  getSession(): Promise<AuthResult>
  getPermissions(): Promise<PermissionsResult>
  lock(): Promise<AuthResult<LockedSession>>
  unlock(password: string): Promise<AuthResult<AuthSession>>
  logout(): Promise<AuthResult<SignedOutSession>>
  onSessionChanged(listener: (state: SessionState) => void): () => void
}
