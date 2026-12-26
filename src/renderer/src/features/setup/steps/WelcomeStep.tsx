import { useId } from 'react'
import { Check, Languages } from 'lucide-react'
import { ar } from '../locales/ar'
import { en } from '../locales/en'
import type { SetupLanguage } from '../types/setup.types'
import '../styles/welcomeStep.css'

export interface WelcomeStepProps {
  language: SetupLanguage
  onLanguageChange: (language: SetupLanguage) => void
}

// SetupLayout renders the Aura POS brand, welcome title and introduction.
// The parent owns the language so the entire wizard changes together.
export default function WelcomeStep({
  language,
  onLanguageChange
}: WelcomeStepProps): React.JSX.Element {
  const group = useId()
  const hintId = group + '-hint'
  const t = language === 'ar' ? ar : en
  const options = [
    { code: 'en', direction: 'ltr', sample: 'Aa', name: t.common.english },
    { code: 'ar', direction: 'rtl', sample: 'أب', name: t.common.arabic }
  ] as const

  return (
    <fieldset
      className="setup-welcome"
      lang={language}
      dir={language === 'ar' ? 'rtl' : 'ltr'}
      aria-describedby={hintId}
    >
      <legend className="setup-welcome__legend">
        <span>
          <Languages size={19} aria-hidden="true" />
          {t.welcome.chooseLanguage}
        </span>
      </legend>

      {/* Keep English on the left and Arabic on the right within the grid. */}
      <div className="setup-welcome__choices" dir="ltr">
        {options.map(({ code, direction, sample, name }) => (
          <label key={code} className="setup-welcome__choice" lang={code} dir={direction}>
            <input
              className="setup-welcome__radio"
              type="radio"
              name={group}
              value={code}
              checked={language === code}
              onChange={() => onLanguageChange(code)}
            />
            <span className="setup-welcome__card">
              <span className="setup-welcome__sample" aria-hidden="true">{sample}</span>
              <strong>{name}</strong>
              <span className="setup-welcome__check" aria-hidden="true">
                <Check size={15} strokeWidth={3} />
              </span>
            </span>
          </label>
        ))}
      </div>

      <p className="setup-welcome__hint" id={hintId}>{t.welcome.languageHint}</p>
    </fieldset>
  )
}
