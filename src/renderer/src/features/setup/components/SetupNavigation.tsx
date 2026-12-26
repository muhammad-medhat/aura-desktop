import { ArrowLeft, ArrowRight, Check, Loader2, LogIn } from 'lucide-react'
import type { SetupWizardController } from '../hooks/useSetupWizard'
import type { SetupLanguage } from '../types/setup.types'
import { ar } from '../locales/ar'
import { en } from '../locales/en'
import '../styles/setupNavigation.css'

export interface SetupNavigationProps {
  language: SetupLanguage
  wizard: Pick<SetupWizardController,
    'currentStep' | 'isSubmitting' | 'nextStep' | 'previousStep' | 'submitSetup'>
  onLogin: () => void
  disabled?: boolean
}

function navigationState({ language, wizard, onLogin, disabled }: SetupNavigationProps) {
  const { currentStep, isSubmitting, nextStep, previousStep, submitSetup } = wizard
  const rtl = language === 'ar'
  const labels = rtl ? ar.common : en.common
  const forward = rtl ? ArrowLeft : ArrowRight
  const actions = {
    1: { label: labels.start, icon: forward, run: nextStep },
    2: { label: labels.next, icon: forward, run: nextStep },
    3: { label: labels.submit, icon: Check, run: submitSetup },
    4: { label: labels.login, icon: LogIn, run: onLogin }
  }
  const action = actions[currentStep]
  const blocked = isSubmitting || Boolean(disabled)

  return {
    rtl,
    blocked,
    showBack: currentStep === 2 || currentStep === 3,
    backLabel: labels.back,
    BackIcon: rtl ? ArrowRight : ArrowLeft,
    PrimaryIcon: isSubmitting ? Loader2 : action.icon,
    label: isSubmitting ? labels.saving : action.label,
    goBack: () => {
      if (!blocked && (currentStep === 2 || currentStep === 3)) previousStep()
    },
    proceed: () => {
      if (!blocked) void action.run()
    }
  }
}

export default function SetupNavigation(props: SetupNavigationProps): React.JSX.Element {
  const { language, wizard } = props
  const { currentStep, isSubmitting } = wizard
  const { rtl, blocked, showBack, backLabel, BackIcon, PrimaryIcon, label, goBack, proceed } =
    navigationState(props)

  return (
    <div className="setup-navigation" dir={rtl ? 'rtl' : 'ltr'} lang={language}>
      {showBack && (
        <button
          className="setup-navigation__button setup-navigation__back"
          type="button"
          disabled={blocked}
          onClick={goBack}
        >
          <BackIcon size={18} aria-hidden="true" />
          <span>{backLabel}</span>
        </button>
      )}
      <button
        className="setup-navigation__button setup-navigation__primary"
        type="button"
        disabled={blocked}
        aria-busy={isSubmitting}
        onClick={proceed}
      >
        <span>{label}</span>
        <PrimaryIcon
          size={19}
          strokeWidth={2.2}
          aria-hidden="true"
          className={isSubmitting ? 'setup-navigation__spinner' : undefined}
          style={rtl && currentStep === 4 && !isSubmitting ? { transform: 'scaleX(-1)' } : undefined}
        />
      </button>
      <span className="setup-navigation__status" role="status">
        {isSubmitting ? label : ''}
      </span>
    </div>
  )
}
