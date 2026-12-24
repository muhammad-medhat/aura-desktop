import { createContext, useContext, useLayoutEffect, useState } from 'react'

import type { ReactNode } from 'react'

import en from '../i18n/en'
import ar from '../i18n/ar'

type Language = 'en' | 'ar'

type TranslationKey = keyof typeof en

interface LanguageContextType {
  language: Language
  isRTL: boolean
  toggleLanguage: () => void
  t: (key: TranslationKey) => string
}

interface LanguageProviderProps {
  children: ReactNode
}

const translations = { en, ar }

const LanguageContext = createContext<LanguageContextType | null>(null)

export function LanguageProvider({ children }: LanguageProviderProps): React.JSX.Element {
  const [language, setLanguage] = useState<Language>(() => {
    const savedLanguage = localStorage.getItem('language')

    return savedLanguage === 'en' ? 'en' : 'ar'
  })

  const isRTL = language === 'ar'

  useLayoutEffect(() => {
    document.documentElement.lang = language
    document.documentElement.dir = isRTL ? 'rtl' : 'ltr'

    localStorage.setItem('language', language)
  }, [language, isRTL])

  const toggleLanguage = (): void => {
    setLanguage((previous) => (previous === 'en' ? 'ar' : 'en'))
  }

  const t = (key: TranslationKey): string => {
    return translations[language][key]
  }

  return (
    <LanguageContext.Provider value={{ language, isRTL, toggleLanguage, t }}>
      {children}
    </LanguageContext.Provider>
  )
}

export function useLanguage(): LanguageContextType {
  const context = useContext(LanguageContext)

  if (!context) {
    throw new Error('useLanguage must be used within LanguageProvider')
  }

  return context
}
