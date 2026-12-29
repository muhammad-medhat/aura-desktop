import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import { createAuthStore } from './authStore'

function useAuthValue() {
  const [store] = useState(() => createAuthStore(window.auraAuth))
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  useEffect(store.start, [store])

  return useMemo(() => ({
    ...state,
    ...store.actions,
    user: state.session?.status === 'authenticated' ? state.session.user : null,
    isLoading: state.status === 'loading',
    isAuthenticated: state.session?.status === 'authenticated' && !state.session.mustChangePassword,
    isLocked: state.status === 'locked',
    isBusy: state.pending !== null
  }), [state, store])
}

export type AuthContextValue = ReturnType<typeof useAuthValue>
const AuthContext = createContext<AuthContextValue | null>(null)

export function AuthProvider({ children }: { children: ReactNode }): React.JSX.Element {
  const value = useAuthValue()
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext)
  if (!value) throw new Error('useAuth requires AuthProvider')
  return value
}
