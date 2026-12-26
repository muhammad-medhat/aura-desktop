import { useId } from 'react'
import type { ReactNode } from 'react'
import { AlertCircle, CheckCircle2 } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { ar } from '../locales/ar'
import { en } from '../locales/en'
import type { SetupValidationKey } from '../locales/en'
import type { SetupLanguage } from '../types/setup.types'
import '../styles/setupFields.css'

export interface SetupFieldProps {
  language: SetupLanguage
  name: string
  label: string
  value: string
  onChange: (value: string) => void
  icon?: LucideIcon
  placeholder?: string
  type?: 'text' | 'tel' | 'password'
  inputDir?: 'auto' | 'ltr' | 'rtl'
  autoComplete?: string
  required?: boolean
  optional?: boolean
  disabled?: boolean
  hint?: string
  error?: SetupValidationKey | undefined
  success?: string | undefined
  endControl?: ReactNode
  sensitive?: boolean
}

export default function SetupField({
  language, name, label, value, onChange, icon: Icon, placeholder,
  type = 'text', inputDir = type === 'tel' ? 'ltr' : 'auto',
  autoComplete, required, optional, disabled, hint, error, success,
  endControl, sensitive = false
}: SetupFieldProps): React.JSX.Element {
  const id = useId()
  const t = language === 'ar' ? ar : en
  const message = error ? t.validation[error] : success
  const descriptions = [hint && id + '-hint', message && id + '-message']
    .filter(Boolean).join(' ')

  return (
    <div className="setup-field" lang={language} dir={language === 'ar' ? 'rtl' : 'ltr'}>
      <label className="setup-field__label" htmlFor={id}>
        {label}
        {required && <span aria-hidden="true" className="setup-field__star">*</span>}
        {optional && !required && <small>({t.common.optional})</small>}
      </label>
      <div
        className="setup-field__control"
        data-state={error ? 'error' : success ? 'success' : 'idle'}
        data-disabled={disabled || undefined}
      >
        {Icon && <Icon size={18} aria-hidden="true" />}
        <input
          id={id}
          name={name}
          type={type}
          value={value}
          dir={inputDir}
          placeholder={placeholder}
          onChange={(event) => onChange(event.currentTarget.value)}
          required={required}
          disabled={disabled}
          autoComplete={autoComplete}
          autoCapitalize={sensitive ? 'none' : undefined}
          autoCorrect={sensitive ? 'off' : undefined}
          spellCheck={sensitive ? false : undefined}
          aria-invalid={Boolean(error)}
          aria-describedby={descriptions || undefined}
        />
        {endControl}
      </div>
      {hint && <small id={id + '-hint'} className="setup-field__hint">{hint}</small>}
      <div role="status" aria-atomic="true" className="setup-field__status">
        {message && (
          <span id={id + '-message'} className={error ? 'setup-field__error' : 'setup-field__success'}>
            {error ? <AlertCircle size={16} aria-hidden="true" /> : <CheckCircle2 size={16} aria-hidden="true" />}
            {message}
          </span>
        )}
      </div>
    </div>
  )
}
