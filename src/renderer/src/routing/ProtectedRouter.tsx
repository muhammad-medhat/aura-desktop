import { useEffect, useSyncExternalStore } from 'react'
import type { ComponentType } from 'react'
import { ShieldAlert } from 'lucide-react'
import AppLayout from '../components/AppLayout'
import { useAuth } from '../contexts/AuthContext'
import { useEdition } from '../contexts/EditionContext'
import { useLanguage } from '../contexts/LanguageContext'
import ChangePassword from '../features/auth/ChangePassword'
import LoginPage from '../features/auth/LoginPage'
import { allowedPages, resolvePage } from './routes'
import type { PageId } from './routes'
import Dashboard from '../pages/Dashboard'
import POS from '../pages/POS'
import Products from '../pages/Products'
import Inventory from '../pages/Inventory'
import Invoices from '../pages/Invoices'
import Reports from '../pages/Reports'
import Settings from '../pages/Settings'
import './routing.css'

const pages: Record<PageId, ComponentType> = {
  dashboard: Dashboard, pos: POS, products: Products, inventory: Inventory,
  invoices: Invoices, reports: Reports, settings: Settings
}

function subscribe(update: () => void): () => void {
  window.addEventListener('hashchange', update)
  return () => window.removeEventListener('hashchange', update)
}

const getHash = (): string => window.location.hash

const messages = {
  ar: {
    loading: 'جارٍ التحقق من الجلسة…', denied: 'ليس لديك صلاحية لفتح هذه الصفحة.',
    unknown: 'الصفحة المطلوبة غير موجودة.', empty: 'لا توجد صفحات متاحة لهذا الحساب.',
    logout: 'تسجيل الخروج', expired: 'انتهت الجلسة. سجّل الدخول مجددًا.'
  },
  en: {
    loading: 'Checking your session…', denied: 'You do not have access to this page.',
    unknown: 'Page not found.', empty: 'No pages are available for this account.',
    logout: 'Sign out', expired: 'Your session expired. Sign in again.'
  }
}

export default function ProtectedRouter(props: { nameAr?: string; nameEn?: string }): React.JSX.Element {
  const auth = useAuth()
  const edition = useEdition()
  const { language, t } = useLanguage()
  const text = messages[language]
  const hash = useSyncExternalStore(subscribe, getHash)
  const session = auth.session
  const expires = session?.status === 'authenticated' ? session.expiresAt : undefined
  const { logout, status } = auth

  // Discard the current destination on sign-out. Old history entries are still guarded.
  useEffect(() => {
    if (status === 'signedOut' && hash) window.location.replace('#')
  }, [hash, status])

  // Main owns the session. Also remove stale content if its notification is delayed.
  useEffect(() => {
    if (status !== 'authenticated' || !Number.isSafeInteger(expires)) return
    let timer: number
    function check(): void {
      window.clearTimeout(timer)
      const left = Number(expires) - Date.now()
      if (left <= 0) void logout()
      else timer = window.setTimeout(check, Math.min(left, 2147483647))
    }
    check()
    window.addEventListener('focus', check)
    document.addEventListener('visibilitychange', check)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('focus', check)
      document.removeEventListener('visibilitychange', check)
    }
  }, [status, expires, logout])

  if (status === 'loading') {
    return <main className="route-notice" role="status">{text.loading}</main>
  }
  if (status !== 'authenticated') return <LoginPage {...props} />

  if (session?.status === 'authenticated' && session.mustChangePassword) {
    return <main className="required-password"><ChangePassword required /></main>
  }

  const now = Date.now()
  const allowed = allowedPages(auth, edition.can, now)
  const route = resolvePage(hash, allowed)
  function navigate(id: PageId): void {
    if (allowed.includes(id)) window.location.hash = '/' + id
  }

  if (route.kind !== 'page') {
    return (
      <main className="route-notice">
        <section>
          <ShieldAlert size={36} aria-hidden="true" />
          <h1 role="alert">{expires !== undefined && expires <= now ? text.expired : text[route.kind]}</h1>
          {route.kind !== 'empty' && (
            <button type="button" onClick={() => window.location.replace('#/' + route.home)}>
              {t(route.home)}
            </button>
          )}
          <button type="button" disabled={auth.isBusy} onClick={() => void logout()}>
            {text.logout}
          </button>
        </section>
      </main>
    )
  }
  const Page = pages[route.page]
  return (
    <AppLayout key={auth.user?.id} activePage={route.page} allowed={allowed} onNavigate={navigate}>
      <Page />
    </AppLayout>
  )
}
