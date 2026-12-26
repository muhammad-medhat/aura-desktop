import { useId, useState } from 'react'
import { AlertCircle, Banknote, Hash, MapPin, Phone, Store } from 'lucide-react'
import SetupField from '../components/SetupField'
import type { SetupWizardController } from '../hooks/useSetupWizard'
import { ar } from '../locales/ar'
import { en } from '../locales/en'
import type { SetupCurrency, SetupLanguage, StoreFormData } from '../types/setup.types'
import { validateStore } from '../utils/setupValidation'
import type { StoreErrors } from '../utils/setupValidation'
import '../styles/storeStep.css'

export interface StoreStepProps {
  language: SetupLanguage
  store: StoreFormData
  errors: StoreErrors
  updateStore: SetupWizardController['updateStore']
  disabled?: boolean
}

const currencies: readonly SetupCurrency[] = ['EGP', 'SAR', 'AED', 'USD', 'EUR', 'GBP']

export default function StoreStep({
  language, store, errors, updateStore, disabled = false
}: StoreStepProps): React.JSX.Element {
  const t = language === 'ar' ? ar : en
  const id = useId()
  const [nameEdited, setNameEdited] = useState(false)
  const live = validateStore(store)
  // Show the shared requirement only after editing a name or pressing Next.
  const missingName = live.storeNameAr === 'storeNameRequired'
  const showNameError = missingName && (nameEdited || errors.storeNameAr === 'storeNameRequired')
  const nameErrorId = id + '-names-error'
  const currencyId = id + '-currency'
  const supported = currencies.includes(store.currency)

  function changeName(key: 'storeNameAr' | 'storeNameEn', value: string): void {
    setNameEdited(true)
    updateStore(key, value)
  }

  return (
    <div className="store-step" lang={language} dir={language === 'ar' ? 'rtl' : 'ltr'}>
      <fieldset className="store-step__names" aria-describedby={showNameError ? nameErrorId : undefined}>
        <legend>{t.store.nameHint}</legend>
        <div className="store-step__grid">
          <SetupField
            language={language}
            name="storeNameAr"
            label={t.store.storeNameAr}
            placeholder={t.store.storeNameArPlaceholder}
            inputDir="rtl"
            icon={Store}
            value={store.storeNameAr}
            onChange={(value) => changeName('storeNameAr', value)}
            error={missingName ? undefined : live.storeNameAr}
            disabled={disabled}
          />
          <SetupField
            language={language}
            name="storeNameEn"
            label={t.store.storeNameEn}
            placeholder={t.store.storeNameEnPlaceholder}
            inputDir="ltr"
            icon={Store}
            value={store.storeNameEn}
            onChange={(value) => changeName('storeNameEn', value)}
            error={live.storeNameEn}
            disabled={disabled}
          />
        </div>
        {showNameError && (
          <div id={nameErrorId} className="store-step__error" role="alert">
            <AlertCircle size={16} aria-hidden="true" />
            {t.validation.storeNameRequired}
          </div>
        )}
      </fieldset>

      <div className="store-step__grid">
        <SetupField
          language={language}
          name="phone"
          label={t.store.phone}
          placeholder={t.store.phonePlaceholder}
          type="tel"
          autoComplete="tel"
          icon={Phone}
          value={store.phone}
          onChange={(value) => updateStore('phone', value)}
          error={live.phone}
          optional
          disabled={disabled}
        />
        <SetupField
          language={language}
          name="taxNumber"
          label={t.store.taxNumber}
          placeholder={t.store.taxNumberPlaceholder}
          icon={Hash}
          value={store.taxNumber}
          onChange={(value) => updateStore('taxNumber', value)}
          error={live.taxNumber}
          optional
          disabled={disabled}
        />
      </div>

      <SetupField
        language={language}
        name="address"
        label={t.store.address}
        placeholder={t.store.addressPlaceholder}
        icon={MapPin}
        value={store.address}
        onChange={(value) => updateStore('address', value)}
        error={live.address}
        optional
        disabled={disabled}
      />

      <div className="setup-field">
        <label className="setup-field__label" htmlFor={currencyId}>
          {t.store.currency}<span className="setup-field__star" aria-hidden="true">*</span>
        </label>
        <div
          className="setup-field__control"
          data-state={live.currency ? 'error' : 'idle'}
          data-disabled={disabled || undefined}
        >
          <Banknote size={18} aria-hidden="true" />
          <select
            id={currencyId}
            className="store-step__currency"
            name="currency"
            required
            disabled={disabled}
            value={supported ? store.currency : ''}
            aria-invalid={Boolean(live.currency)}
            aria-describedby={currencyId + '-help'}
            onChange={(event) => {
              const code = currencies.find(item => item === event.currentTarget.value)
              if (code) updateStore('currency', code)
            }}
          >
            <option disabled value="">{t.store.currencyPlaceholder}</option>
            {currencies.map(code => (
              <option key={code} value={code}>{t.currencies[code]} ({code})</option>
            ))}
          </select>
        </div>
        <small id={currencyId + '-help'} className="setup-field__hint" role="status">
          {live.currency ? (
            <span className="setup-field__error">
              <AlertCircle size={16} aria-hidden="true" />
              {t.validation[live.currency]}
            </span>
          ) : t.store.currencyHint}
        </small>
      </div>
    </div>
  )
}
