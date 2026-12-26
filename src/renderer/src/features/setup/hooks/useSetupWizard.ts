import { useRef, useState } from 'react'
import type { SetupResult } from '../../../../../shared/setup'
import type { AdminFormData, SetupFormData, SetupStep, StoreFormData } from '../types/setup.types'
import type { AdminErrors, StoreErrors } from '../utils/setupValidation'
import { validateAdmin, validateSetup, validateStore } from '../utils/setupValidation'

type SubmitError = Extract<SetupResult, { ok: false }>['code']

function initialForm(): SetupFormData {
  return {
    store: {
      storeNameAr: '', storeNameEn: '', phone: '', address: '', taxNumber: '', currency: 'EGP'
    },
    admin: { displayName: '', username: '', password: '', confirmPassword: '' }
  }
}

// Mount once in SetupWizard. Language and theme remain in their existing providers.
export function useSetupWizard() {
  const [currentStep, setStep] = useState<SetupStep>(1)
  const [formData, setForm] = useState<SetupFormData>(initialForm)
  const [storeChecked, setStoreChecked] = useState(false)
  const [adminChecked, setAdminChecked] = useState(false)
  const [submitError, setSubmitError] = useState<SubmitError | null>(null)
  const [isSubmitting, setSubmitting] = useState(false)
  // A synchronous lock also covers repeated clicks before React renders.
  const locked = useRef(false)

  // Keep translation keys in the UI. Revalidate edits after an attempted step.
  const errors: { store: StoreErrors, admin: AdminErrors } = {
    store: storeChecked ? validateStore(formData.store) : {},
    admin: adminChecked ? validateAdmin(formData.admin) : {}
  }

  function updateStore<K extends keyof StoreFormData>(key: K, value: StoreFormData[K]): void {
    if (locked.current || currentStep !== 2) return
    setSubmitError(null)
    setForm(prev => ({ ...prev, store: { ...prev.store, [key]: value } }))
  }

  function updateAdmin<K extends keyof AdminFormData>(key: K, value: AdminFormData[K]): void {
    if (locked.current || currentStep !== 3) return
    setSubmitError(null)
    setForm(prev => ({ ...prev, admin: { ...prev.admin, [key]: value } }))
  }

  function nextStep(): void {
    if (locked.current) return
    if (currentStep === 1) {
      setStep(2)
    } else if (currentStep === 2) {
      setStoreChecked(true)
      if (Object.keys(validateStore(formData.store)).length === 0) setStep(3)
    }
  }

  function previousStep(): void {
    if (locked.current || (currentStep !== 2 && currentStep !== 3)) return
    setSubmitError(null)
    setStep(currentStep === 3 ? 2 : 1)
  }

  async function submitSetup(): Promise<void> {
    if (locked.current || currentStep !== 3) return
    setStoreChecked(true)
    setAdminChecked(true)
    const result = validateSetup(formData)
    if (!result.valid) {
      if (Object.keys(result.errors.store).length) setStep(2)
      return
    }

    locked.current = true
    setSubmitting(true)
    setSubmitError(null)
    let completed = false
    try {
      const response = await window.auraSetup.completeSetup(result.input)
      if (!response.ok) {
        setSubmitError(response.code)
        return
      }
      if (response.state.screen !== 'login') {
        setSubmitError('SETUP_FAILED')
        return
      }
      // Keep only the summary fields needed on the completion screen.
      setForm({
        store: {
          ...initialForm().store,
          storeNameAr: result.input.storeNameAr ?? '',
          storeNameEn: result.input.storeNameEn ?? '',
          currency: result.input.currency
        },
        admin: { ...initialForm().admin, username: result.input.username }
      })
      setStoreChecked(false)
      setAdminChecked(false)
      setStep(4)
      completed = true
    } catch {
      // Never log a password, setup payload or raw IPC exception.
      setSubmitError('SETUP_FAILED')
    } finally {
      locked.current = completed
      setSubmitting(false)
    }
  }

  return {
    currentStep, formData, errors, isSubmitting, submitError,
    updateStore, updateAdmin, nextStep, previousStep, submitSetup
  }
}

export type SetupWizardController = ReturnType<typeof useSetupWizard>
