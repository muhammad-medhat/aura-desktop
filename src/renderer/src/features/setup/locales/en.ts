import type { SetupInput, SetupResult, SetupState } from '../../../../../shared/setup'

type ErrorCode = Extract<SetupResult, { ok: false }>['code']
type RecoveryReason = Extract<SetupState, { screen: 'recovery' }>['reason']

export const en = {
  common: {
    title: 'Set up Aura POS',
    progress: 'Setup progress',
    step: 'Step {current} of {total}',
    completed: 'Completed',
    current: 'Current step',
    language: 'Language',
    arabic: 'العربية',
    english: 'English',
    lightMode: 'Switch to light mode',
    darkMode: 'Switch to dark mode',
    optional: 'Optional',
    required: 'Required',
    back: 'Back',
    next: 'Next',
    start: 'Get started',
    submit: 'Create account and finish setup',
    saving: 'Saving your settings…',
    retry: 'Try again',
    login: 'Go to sign in'
  },
  steps: {
    welcome: 'Welcome',
    welcomeDescription: 'Choose your language',
    store: 'Store information',
    storeDescription: 'Enter store details and currency',
    admin: 'Administrator account',
    adminDescription: 'Create your sign-in details',
    complete: 'Setup complete',
    completeDescription: 'Sign in to start using Aura POS'
  },
  welcome: {
    title: 'Welcome to Aura POS',
    description: 'Set up your store and create your administrator account on this device.',
    chooseLanguage: 'Choose your preferred language',
    languageHint: 'You can change the language later in Settings.'
  },
  store: {
    title: 'Tell us about your store',
    description: 'These details will appear on printed invoices.',
    nameHint: 'Enter the store name in Arabic, English, or both.',
    storeNameAr: 'Store name in Arabic',
    storeNameEn: 'Store name in English',
    storeNameArPlaceholder: 'مثال للمستلزمات',
    storeNameEnPlaceholder: 'Example Accessories',
    phone: 'Phone number',
    phonePlaceholder: 'Include the area or country code',
    address: 'Store address',
    addressPlaceholder: 'Street, district, city',
    taxNumber: 'Tax registration number',
    taxNumberPlaceholder: 'Enter the registered number',
    currency: 'Store currency',
    currencyPlaceholder: 'Choose a currency',
    currencyHint: 'Check the currency before recording your first sale.'
  },
  currencies: {
    EGP: 'Egyptian pound',
    SAR: 'Saudi riyal',
    AED: 'UAE dirham',
    USD: 'US dollar',
    EUR: 'Euro',
    GBP: 'British pound'
  },
  admin: {
    title: 'Create your administrator account',
    description: 'Use this account to sign in and manage your store.',
    displayName: 'Full name',
    displayNamePlaceholder: 'Enter your full name',
    username: 'Username',
    usernamePlaceholder: 'Choose a username',
    password: 'Password',
    passwordPlaceholder: 'Enter a password',
    confirmPassword: 'Confirm password',
    confirmPasswordPlaceholder: 'Enter the same password again',
    passwordHint: 'Use at least 15 characters. A phrase with several words can be easier to remember.',
    showPassword: 'Show password',
    hidePassword: 'Hide password',
    showConfirmation: 'Show password confirmation',
    hideConfirmation: 'Hide password confirmation',
    passwordLengthMet: 'Minimum length reached',
    passwordsMatch: 'Passwords match'
  },
  complete: {
    title: 'Your store is ready',
    description: 'Your store settings have been saved and your administrator account has been created.',
    storeName: 'Store name',
    username: 'Username',
    loginHint: 'Sign in with the username and password you just created.'
  },
  validation: {
    storeNameRequired: 'Enter at least one store name.',
    storeNameTooLong: 'Each store name must be 150 characters or fewer.',
    phoneTooLong: 'Use up to 40 characters for the phone number.',
    addressTooLong: 'Use up to 300 characters for the address.',
    taxNumberTooLong: 'Use up to 60 characters for the tax number.',
    currencyRequired: 'Choose a supported currency.',
    displayNameRequired: 'Enter your full name.',
    usernameRequired: 'Enter a username.',
    accountNameTooLong: 'Use up to 100 characters.',
    invalidText: 'Remove line breaks and unsupported characters.',
    passwordRequired: 'Enter a password that contains more than spaces.',
    passwordTooShort: 'Use at least 15 characters.',
    passwordTooLong: 'This password is too long. Choose a shorter one.',
    confirmPasswordRequired: 'Enter your password again.',
    passwordMismatch: 'The passwords do not match.'
  },
  errors: {
    FORBIDDEN: 'This window cannot access setup. Reopen Aura POS.',
    BUSY: 'Setup is already in progress. Please wait.',
    SETUP_CLOSED: 'Initial setup is no longer available. Reopen Aura POS to continue.',
    INVALID_INPUT: 'Check the information you entered and try again.',
    SETUP_FAILED: 'Setup could not be completed. Please try again.'
  },
  startup: {
    loading: 'Checking setup status…',
    unavailable: 'Cannot connect to the app. Reopen Aura POS.',
    recoveryTitle: 'Account recovery required',
    NO_ACTIVE_USERS: 'No active accounts are available. Contact your administrator or support.',
    ADMIN_ROLE_MISSING: 'The administrator role is missing. Contact support.'
  }
} satisfies SetupLocaleContract & Record<string, unknown>

export type SetupTranslations = typeof en
export type SetupValidationKey = keyof SetupTranslations['validation']
export type SetupLocaleContract = {
  currencies: Record<SetupInput['currency'], string>
  errors: Record<ErrorCode, string>
  startup: Record<RecoveryReason, string> & Record<string, string>
}
