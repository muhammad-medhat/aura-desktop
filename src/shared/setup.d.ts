export interface SetupInput {
  username: string
  displayName: string
  password: string
  storeNameAr?: string
  storeNameEn?: string
  phone?: string
  address?: string
  taxNumber?: string
  currency: 'EGP' | 'SAR' | 'AED' | 'USD' | 'EUR' | 'GBP'
}

export type SetupState =
  | { screen: 'setup' }
  | { screen: 'login'; storeNameAr?: string; storeNameEn?: string }
  | { screen: 'recovery'; reason: 'ADMIN_ROLE_MISSING' | 'NO_ACTIVE_USERS' }

export type SetupResult =
  | { ok: true; state: SetupState }
  | { ok: false; code: 'FORBIDDEN' | 'BUSY' | 'SETUP_CLOSED' | 'INVALID_INPUT' | 'SETUP_FAILED' }

export interface SetupBridge {
  getStartupState(): Promise<SetupResult>
  completeSetup(input: SetupInput): Promise<SetupResult>
}
