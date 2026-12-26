import { Languages } from 'lucide-react'
import SetupLayout from './components/SetupLayout'
import SetupNavigation from './components/SetupNavigation'
import SetupProgress from './components/SetupProgress'
import { useSetupWizard } from './hooks/useSetupWizard'
import { ar } from './locales/ar'
import { en } from './locales/en'
import AdminStep from './steps/AdminStep'
import CompletionStep from './steps/CompletionStep'
import StoreStep from './steps/StoreStep'
import WelcomeStep from './steps/WelcomeStep'
import type { SetupLanguage } from './types/setup.types'

export interface SetupWizardProps {
  language: SetupLanguage
  onLanguageChange: (language: SetupLanguage) => void
  onLogin: () => void
}

// Mount only for the 'setup' startup state, inside ThemeProvider and EditionProvider.
// Keep this component mounted when changing languages so form values are preserved.
export default function SetupWizard({
  language,
  onLanguageChange,
  onLogin
}: SetupWizardProps): React.JSX.Element {
  const wizard = useSetupWizard()
  const { currentStep, formData, isSubmitting } = wizard
  const { store, admin } = formData
  const t = language === 'ar' ? ar : en
  const otherLanguage = language === 'ar' ? 'en' : 'ar'
  const languageLabel = otherLanguage === 'ar' ? t.common.arabic : t.common.english

  function renderStep(): React.JSX.Element {
    switch (currentStep) {
      case 1:
        return <WelcomeStep language={language} onLanguageChange={onLanguageChange} />
      case 2:
        return (
          <StoreStep
            language={language}
            store={store}
            errors={wizard.errors.store}
            updateStore={wizard.updateStore}
            disabled={isSubmitting}
          />
        )
      case 3:
        return <AdminStep language={language} wizard={wizard} />
      case 4:
        return (
          <CompletionStep
            language={language}
            storeNameAr={store.storeNameAr}
            storeNameEn={store.storeNameEn}
            currency={store.currency}
            username={admin.username}
          />
        )
    }
  }

  return (
    <SetupLayout
      language={language}
      currentStep={currentStep}
      isSubmitting={isSubmitting}
      progress={<SetupProgress language={language} currentStep={currentStep} />}
      navigation={<SetupNavigation language={language} wizard={wizard} onLogin={onLogin} />}
      languageControl={
        currentStep !== 1 && (
          <button
            type="button"
            className="setup-layout__theme"
            aria-label={t.common.language + ' — ' + languageLabel}
            title={languageLabel}
            disabled={isSubmitting}
            onClick={() => onLanguageChange(otherLanguage)}
          >
            <Languages size={19} aria-hidden="true" />
          </button>
        )
      }
    >
      {renderStep()}
    </SetupLayout>
  )
}
