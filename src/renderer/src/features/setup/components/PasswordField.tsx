import { useState } from 'react'
import { Eye, EyeOff, LockKeyhole } from 'lucide-react'
import { ar } from '../locales/ar'
import { en } from '../locales/en'
import type { SetupValidationKey } from '../locales/en'
import type { SetupLanguage } from '../types/setup.types'
import { validatePassword, validateConfirmation } from '../utils/setupValidation'
import SetupField from './SetupField'

export type PasswordFieldProps = {
  language: SetupLanguage
  value: string
  onChange: (value: string) => void
  disabled?: boolean | undefined
  error?: SetupValidationKey | undefined
} & (
  | { name: 'password' }
  | { name: 'confirmPassword'; password: string }
)

export default function PasswordField(props: PasswordFieldProps): React.JSX.Element {
  const { language, name, value, disabled = false, onChange, error } = props
  const [visible, setVisible] = useState(false)
  const shown = visible && !disabled
  const t = language === 'ar' ? ar.admin : en.admin
  const confirmation = name === 'confirmPassword'
  const show = confirmation ? t.showConfirmation : t.showPassword
  const hide = confirmation ? t.hideConfirmation : t.hidePassword
  const toggleLabel = shown ? hide : show

  let success: string | undefined
  if (!error && value && !validatePassword(value)) {
    if (props.name === 'password') success = t.passwordLengthMet
    else if (!validateConfirmation(props.password, value)) success = t.passwordsMatch
  }

  return (
    <SetupField
      name={name}
      language={language}
      label={confirmation ? t.confirmPassword : t.password}
      placeholder={confirmation ? t.confirmPasswordPlaceholder : t.passwordPlaceholder}
      hint={confirmation ? '' : t.passwordHint}
      icon={LockKeyhole}
      type={shown ? 'text' : 'password'}
      autoComplete="new-password"
      sensitive
      required
      disabled={disabled}
      value={value}
      onChange={onChange}
      error={error}
      success={success}
      endControl={
        <button
          type="button"
          className="setup-field__toggle"
          disabled={disabled}
          aria-label={toggleLabel}
          title={toggleLabel}
          onClick={() => setVisible(previous => !previous)}
        >
          {shown ? <EyeOff size={19} aria-hidden="true" /> : <Eye size={19} aria-hidden="true" />}
        </button>
      }
    />
  )
}
