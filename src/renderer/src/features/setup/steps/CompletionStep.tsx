import { Banknote, Check, KeyRound, Store, UserRound } from 'lucide-react'
import { ar } from '../locales/ar'
import { en } from '../locales/en'
import type { SetupCurrency, SetupLanguage } from '../types/setup.types'
import '../styles/completionStep.css'

export interface CompletionStepProps {
  language: SetupLanguage
  storeNameAr: string
  storeNameEn: string
  currency: SetupCurrency
  username: string
}

// Render at step 4 only. SetupLayout owns the success heading and description.
// SetupNavigation owns the sign-in action. No account data is fetched here.
export default function CompletionStep({
  language,
  storeNameAr,
  storeNameEn,
  currency,
  username
}: CompletionStepProps): React.JSX.Element {
  const rtl = language === 'ar'
  const t = rtl ? ar : en
  const arabic = storeNameAr.trim()
  const english = storeNameEn.trim()
  const primary = rtl ? arabic || english : english || arabic
  const secondary = rtl ? english : arabic

  return (
    <div className="setup-complete" lang={language} dir={rtl ? 'rtl' : 'ltr'}>
      <div className="setup-complete__badge" aria-hidden="true">
        <Check size={30} strokeWidth={2.8} />
      </div>

      <dl className="setup-complete__summary">
        <div className="setup-complete__row">
          <dt><Store size={18} aria-hidden="true" />{t.complete.storeName}</dt>
          <dd>
            <bdi dir="auto">{primary}</bdi>
            {secondary && secondary !== primary && (
              <small><bdi dir="auto">{secondary}</bdi></small>
            )}
          </dd>
        </div>
        <div className="setup-complete__row">
          <dt><Banknote size={18} aria-hidden="true" />{t.store.currency}</dt>
          <dd>
            {t.currencies[currency]} <bdi className="setup-complete__code" dir="ltr">{currency}</bdi>
          </dd>
        </div>
        <div className="setup-complete__row">
          <dt><UserRound size={18} aria-hidden="true" />{t.complete.username}</dt>
          <dd><bdi className="setup-complete__username" dir="auto">{username}</bdi></dd>
        </div>
      </dl>

      <p className="setup-complete__hint">
        <KeyRound size={18} aria-hidden="true" />
        <span>{t.complete.loginHint}</span>
      </p>
    </div>
  )
}
