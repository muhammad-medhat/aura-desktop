import type { SetupInput } from '../../../../../shared/setup'
import type { SetupValidationKey } from '../locales/en'
import type { AdminFormData, StoreFormData, SetupFormData, SetupCurrency } from '../types/setup.types'

// Keep error keys in state so a language switch can retranslate existing errors.
type Errors<T> = Partial<Record<keyof T, SetupValidationKey>>
export type StoreErrors = Errors<StoreFormData>
export type AdminErrors = Errors<AdminFormData>

const supported = {
  EGP: true, SAR: true, AED: true, USD: true, EUR: true, GBP: true
} satisfies Record<SetupCurrency, boolean>

export const MIN_PASSWORD_LENGTH = 15
export const MAX_PASSWORD_BYTES = 1024
const encoder = new TextEncoder()

function textError(
  value: string,
  limit: number,
  tooLong: SetupValidationKey,
  required?: SetupValidationKey
): SetupValidationKey | undefined {
  if (/[\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(value)) return 'invalidText'
  if (value.length > limit) return tooLong
  if (!value.trim()) return required
  return undefined
}

export function validateStore(store: StoreFormData): StoreErrors {
  const errors: StoreErrors = {}
  const limits = [
    ['storeNameAr', 150, 'storeNameTooLong'],
    ['storeNameEn', 150, 'storeNameTooLong'],
    ['phone', 40, 'phoneTooLong'],
    ['address', 300, 'addressTooLong'],
    ['taxNumber', 60, 'taxNumberTooLong']
  ] as const

  for (const [field, max, message] of limits) {
    const error = textError(store[field], max, message)
    if (error) errors[field] = error
  }
  // Show a single shared message for the pair of name fields.
  if (!store.storeNameAr.trim() && !store.storeNameEn.trim() &&
      !errors.storeNameAr && !errors.storeNameEn) {
    errors.storeNameAr = 'storeNameRequired'
  }
  if (typeof store.currency !== 'string' ||
      !Object.prototype.hasOwnProperty.call(supported, store.currency)) {
    errors.currency = 'currencyRequired'
  }
  return errors
}

export function validatePassword(password: string): SetupValidationKey | undefined {
  if (password.length > MAX_PASSWORD_BYTES) return 'passwordTooLong'
  if (!password.trim()) return 'passwordRequired'
  if (/[\uD800-\uDFFF]/u.test(password)) return 'invalidText'
  if (encoder.encode(password).length > MAX_PASSWORD_BYTES) return 'passwordTooLong'
  if (Array.from(password).length < MIN_PASSWORD_LENGTH) return 'passwordTooShort'
  return undefined
}

export function validateConfirmation(
  password: string,
  confirmation: string
): SetupValidationKey | undefined {
  if (!confirmation) return 'confirmPasswordRequired'
  if (confirmation !== password) return 'passwordMismatch'
  return undefined
}

export function validateAdmin(admin: AdminFormData): AdminErrors {
  const errors: AdminErrors = {}
  const name = textError(admin.displayName, 100, 'accountNameTooLong', 'displayNameRequired')
  const user = textError(admin.username, 100, 'accountNameTooLong', 'usernameRequired')
  const password = validatePassword(admin.password)
  const confirmation = validateConfirmation(admin.password, admin.confirmPassword)
  if (name) errors.displayName = name
  if (user) errors.username = user
  if (password) errors.password = password
  if (confirmation) errors.confirmPassword = confirmation
  return errors
}

export function validateSetup(form: SetupFormData) {
  const store = validateStore(form.store)
  const admin = validateAdmin(form.admin)
  const errors = { store, admin }
  if (Object.keys(store).length || Object.keys(admin).length) {
    return { valid: false, errors } as const
  }

  // Explicit allowlist. Never send confirmation or unrelated form state.
  const input: SetupInput = {
    storeNameAr: form.store.storeNameAr.trim(),
    storeNameEn: form.store.storeNameEn.trim(),
    phone: form.store.phone.trim(),
    address: form.store.address.trim(),
    taxNumber: form.store.taxNumber.trim(),
    currency: form.store.currency,
    displayName: form.admin.displayName.trim(),
    username: form.admin.username.trim(),
    password: form.admin.password
  }
  return { valid: true, errors, input } as const
}
