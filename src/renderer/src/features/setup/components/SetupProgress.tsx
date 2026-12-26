import { Check, Flag, Languages, Store, UserRound } from 'lucide-react'
import { ar } from '../locales/ar'
import { en } from '../locales/en'
import type { SetupLanguage, SetupStep } from '../types/setup.types'
import '../styles/setupProgress.css'

export interface SetupProgressProps {
  currentStep: SetupStep
  language: SetupLanguage
}

const steps = [
  { id: 1, title: 'welcome', description: 'welcomeDescription', icon: Languages },
  { id: 2, title: 'store', description: 'storeDescription', icon: Store },
  { id: 3, title: 'admin', description: 'adminDescription', icon: UserRound },
  { id: 4, title: 'complete', description: 'completeDescription', icon: Flag }
] as const

function stepStatus(id: SetupStep, currentStep: SetupStep) {
  if (id === currentStep) return 'current'
  return id < currentStep ? 'completed' : 'upcoming'
}

export default function SetupProgress({
  currentStep,
  language
}: SetupProgressProps): React.JSX.Element {
  const t = language === 'ar' ? ar : en

  return (
    <ol
      className="setup-progress"
      role="list"
      aria-label={t.common.progress}
      lang={language}
      dir={language === 'ar' ? 'rtl' : 'ltr'}
    >
      {steps.map((step) => {
        const status = stepStatus(step.id, currentStep)
        const Icon = status === 'completed' ? Check : step.icon

        return (
          <li
            key={step.id}
            className="setup-progress__item"
            data-status={status}
            aria-current={status === 'current' ? 'step' : undefined}
          >
            <span className="setup-progress__marker" aria-hidden="true">
              <Icon size={19} strokeWidth={status === 'completed' ? 3 : 2} />
            </span>
            <div className="setup-progress__copy">
              <span className="setup-progress__title">
                <bdi className="setup-progress__number" aria-hidden="true">
                  {String(step.id).padStart(2, '0')}
                </bdi>
                <span>{t.steps[step.title]}</span>
              </span>
              <span className="setup-progress__description">{t.steps[step.description]}</span>
              {status === 'completed' && (
                <span className="setup-progress__sr">{t.common.completed}</span>
              )}
            </div>
          </li>
        )
      })}
    </ol>
  )
}
