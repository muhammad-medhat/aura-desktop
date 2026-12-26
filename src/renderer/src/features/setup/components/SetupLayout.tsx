import { useEffect, useId, useRef } from 'react'
import type { ReactNode } from 'react'
import { Moon, Store, Sun } from 'lucide-react'
import EditionBadge from '../../../components/EditionBadge'
import { useTheme } from '../../../contexts/ThemeContext'
import { ar } from '../locales/ar'
import { en } from '../locales/en'
import type { SetupLanguage, SetupStep } from '../types/setup.types'
import '../styles/setupLayout.css'

export interface SetupLayoutProps {
  language: SetupLanguage
  currentStep: SetupStep
  progress: ReactNode
  navigation: ReactNode
  children: ReactNode
  languageControl?: ReactNode
  isSubmitting?: boolean
}

export default function SetupLayout({
  language,
  currentStep,
  progress,
  navigation,
  children,
  languageControl,
  isSubmitting = false
}: SetupLayoutProps): React.JSX.Element {
  const { isDark, toggleTheme } = useTheme()
  const t = language === 'ar' ? ar : en
  const pages = { 1: t.welcome, 2: t.store, 3: t.admin, 4: t.complete }
  const page = pages[currentStep]
  const themeLabel = isDark ? t.common.lightMode : t.common.darkMode
  const heading = useRef<HTMLHeadingElement>(null)
  const body = useRef<HTMLDivElement>(null)
  const headingId = useId()

  useEffect(() => {
    body.current?.scrollTo(0, 0)
    heading.current?.focus({ preventScroll: true })
  }, [currentStep])

  return (
    <main
      className="setup-layout"
      data-mode={isDark ? 'dark' : 'light'}
      lang={language}
      dir={language === 'ar' ? 'rtl' : 'ltr'}
      aria-label={t.common.title}
    >
      <div className="setup-layout__card">
        <aside className="setup-layout__rail" aria-label={t.common.progress}>
          <div className="setup-layout__brand" dir="ltr">
            <Store size={24} aria-hidden="true" />
            <strong>Aura POS</strong>
            <EditionBadge />
          </div>
          <div className="setup-layout__progress">{progress}</div>
        </aside>

        <section className="setup-layout__panel" aria-labelledby={headingId}>
          <div className="setup-layout__toolbar">
            <span aria-live="polite">
              {t.common.step.replace('{current}', String(currentStep)).replace('{total}', '4')}
            </span>
            {languageControl}
            <button
              type="button"
              className="setup-layout__theme"
              title={themeLabel}
              aria-label={themeLabel}
              onClick={toggleTheme}
            >
              {isDark ? <Sun size={19} aria-hidden="true" /> : <Moon size={19} aria-hidden="true" />}
            </button>
          </div>
          <div className="setup-layout__body" ref={body} aria-busy={isSubmitting}>
            <h1 id={headingId} ref={heading} tabIndex={-1}>{page.title}</h1>
            <p className="setup-layout__intro">{page.description}</p>
            {children}
          </div>
          <footer className="setup-layout__footer">{navigation}</footer>
        </section>
      </div>
    </main>
  )
}
