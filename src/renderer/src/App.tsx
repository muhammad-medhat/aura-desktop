import { useEffect, useState } from 'react'
import type { SetupState } from '../../shared/setup'

import ProtectedRouter from './routing/ProtectedRouter'
import { useLanguage } from './contexts/LanguageContext'
import { useTheme } from './contexts/ThemeContext'
import SetupWizard from './features/setup/SetupWizard'
import { ar } from './features/setup/locales/ar'
import { en } from './features/setup/locales/en'

type StartupView = SetupState | { screen: 'loading' } | { screen: 'error' }

export default function App(): React.JSX.Element {
  const { language, isRTL, toggleLanguage } = useLanguage()
  const { isDark } = useTheme()
  const t = language === 'ar' ? ar : en
  const [view, setView] = useState<StartupView>({ screen: 'loading' })
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let active = true

    async function checkStartup(): Promise<void> {
      try {
        const result = await window.auraSetup.getStartupState()
        if (!active) return
        if (result.ok && result.state.screen === 'setup') {
          setView({ screen: 'setup' })
        } else if (result.ok && result.state.screen === 'login') {
          setView(result.state)
        } else if (
          result.ok && result.state.screen === 'recovery' &&
          (result.state.reason === 'ADMIN_ROLE_MISSING' || result.state.reason === 'NO_ACTIVE_USERS')
        ) {
          setView(result.state)
        } else {
          setView({ screen: 'error' })
        }
      } catch {
        if (active) setView({ screen: 'error' })
      }
    }

    void checkStartup()
    return () => {
      active = false
    }
  }, [attempt])

  function retry(): void {
    setView({ screen: 'loading' })
    setAttempt(previous => previous + 1)
  }

  if (view.screen === 'setup') {
    return (
      <SetupWizard
        language={language}
        onLanguageChange={(next) => {
          if (next !== language) toggleLanguage()
        }}
        onLogin={retry}
      />
    )
  }

  if (view.screen === 'login') {
    return <ProtectedRouter nameAr={view.storeNameAr} nameEn={view.storeNameEn} />
  }

  return (
    <main
      className="setup-layout"
      data-mode={isDark ? 'dark' : 'light'}
      lang={language}
      dir={isRTL ? 'rtl' : 'ltr'}
    >
      <section style={{
        width: 'min(100%, 460px)', padding: 32, borderRadius: 18,
        background: 'var(--setup-surface)', border: '1px solid var(--setup-line)'
      }}>
        <strong dir="ltr" style={{ color: 'var(--setup-accent)' }}>Aura POS</strong>
        {view.screen === 'loading' && <p role="status">{t.startup.loading}</p>}
        {view.screen === 'recovery' && (
          <>
            <h1>{t.startup.recoveryTitle}</h1>
            <p role="alert">{t.startup[view.reason]}</p>
          </>
        )}
        {view.screen === 'error' && <p role="alert">{t.startup.unavailable}</p>}
        {(view.screen === 'error' || view.screen === 'recovery') && (
          <button
            className="setup-navigation__button setup-navigation__primary"
            type="button"
            onClick={retry}
          >
            {t.common.retry}
          </button>
        )}
      </section>
    </main>
  )
}
