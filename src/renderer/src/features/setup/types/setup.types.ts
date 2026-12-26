import type { SetupInput } from '../../../../../shared/setup'

// Wizard steps
export type SetupStep = 1 | 2 | 3 | 4

// Supported languages
export type SetupLanguage = 'ar' | 'en'

// Supported currencies from the existing IPC contract
export type SetupCurrency = SetupInput['currency']

// Store information
export interface StoreFormData {
  storeNameAr: string
  storeNameEn: string
  phone: string
  address: string
  taxNumber: string
  currency: SetupCurrency
}

// Administrator information
export interface AdminFormData {
  displayName: string
  username: string
  password: string
  confirmPassword: string
}

// Complete wizard form data
export interface SetupFormData {
  store: StoreFormData
  admin: AdminFormData
}

// Validation errors
export type StoreFormErrors = Partial<Record<keyof StoreFormData, string>>

export type AdminFormErrors = Partial<Record<keyof AdminFormData, string>>

export interface SetupFormErrors {
  store: StoreFormErrors
  admin: AdminFormErrors
}

// Wizard state
export interface SetupWizardState {
  currentStep: SetupStep
  formData: SetupFormData
  errors: SetupFormErrors
  isSubmitting: boolean
  submitError: string | null
}

// Progress indicator
export interface SetupStepInfo {
  id: SetupStep
  title: string
  description: string
}

// Currency dropdown
export interface CurrencyOption {
  code: SetupCurrency
  name: string
}
