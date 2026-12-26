import { useState } from 'react'
import { AlertCircle, AtSign, UserRound } from 'lucide-react'
import SetupField from '../components/SetupField'
import PasswordField from '../components/PasswordField'
import type { SetupWizardController } from '../hooks/useSetupWizard'
import { ar } from '../locales/ar'
import { en } from '../locales/en'
import type { AdminFormData, SetupLanguage } from '../types/setup.types'
import { MIN_PASSWORD_LENGTH, validateAdmin } from '../utils/setupValidation'
import '../styles/adminStep.css'

export interface AdminStepProps {
  language: SetupLanguage
  wizard: Pick<SetupWizardController,
    'formData' | 'errors' | 'updateAdmin' | 'isSubmitting' | 'submitError' | 'submitSetup'>
}

export default function AdminStep({ language, wizard }: AdminStepProps): React.JSX.Element {
  const t = language === 'ar' ? ar : en
  const { formData, errors, updateAdmin, isSubmitting, submitError, submitSetup } = wizard
  const admin = formData.admin
  const [edited, setEdited] = useState<Partial<Record<keyof AdminFormData, boolean>>>({})
  const live = validateAdmin(admin)

  function fieldError(key: keyof AdminFormData) {
    return edited[key] || admin[key] || errors.admin[key] ? live[key] : undefined
  }

  function change(key: keyof AdminFormData, value: string): void {
    if (isSubmitting) return
    setEdited(previous => ({ ...previous, [key]: true }))
    updateAdmin(key, value)
  }

  // Remount the visibility controls when saving so a failed attempt returns masked.
  const mode = isSubmitting ? 'saving' : 'editing'
  const count = Array.from(admin.password).length
  const showCount = count > 0 && live.password === 'passwordTooShort'

  return (
    <div
      className="admin-step"
      lang={language}
      dir={language === 'ar' ? 'rtl' : 'ltr'}
      onKeyDown={(event) => {
        // Only Enter in an input submits. Keep the eye buttons keyboard accessible.
        if (event.key !== 'Enter' || event.nativeEvent.isComposing ||
            !(event.target instanceof HTMLInputElement)) return
        event.preventDefault()
        if (!event.repeat && !isSubmitting) void submitSetup()
      }}
    >
      {submitError && !isSubmitting && (
        <div className="admin-step__alert" role="alert">
          <AlertCircle size={19} aria-hidden="true" />
          <span>{t.errors[submitError]}</span>
        </div>
      )}

      <div className="admin-step__identity">
        <SetupField
          language={language}
          name="displayName"
          label={t.admin.displayName}
          placeholder={t.admin.displayNamePlaceholder}
          icon={UserRound}
          value={admin.displayName}
          onChange={(value) => change('displayName', value)}
          autoComplete="name"
          error={fieldError('displayName')}
          disabled={isSubmitting}
          required
        />
        <SetupField
          language={language}
          name="username"
          label={t.admin.username}
          placeholder={t.admin.usernamePlaceholder}
          icon={AtSign}
          value={admin.username}
          onChange={(value) => change('username', value)}
          autoComplete="username"
          error={fieldError('username')}
          disabled={isSubmitting}
          required
        />
      </div>

      <div className="admin-step__password">
        <PasswordField
          key={'password-' + mode}
          language={language}
          name="password"
          value={admin.password}
          onChange={(value) => change('password', value)}
          error={fieldError('password')}
          disabled={isSubmitting}
        />
        {showCount && (
          <bdi className="admin-step__count" dir="ltr" aria-hidden="true">
            {count} / {MIN_PASSWORD_LENGTH}
          </bdi>
        )}
      </div>

      <PasswordField
        key={'confirmation-' + mode}
        language={language}
        name="confirmPassword"
        password={admin.password}
        value={admin.confirmPassword}
        onChange={(value) => change('confirmPassword', value)}
        error={fieldError('confirmPassword')}
        disabled={isSubmitting}
      />

      {/* SetupNavigation already announces saving through its live region. */}
      {isSubmitting && <div className="admin-step__saving" aria-hidden="true" />}
    </div>
  )
}
