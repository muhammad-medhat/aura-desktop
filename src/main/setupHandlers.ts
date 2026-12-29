import type { SetupInput, SetupResult, SetupState } from '../shared/setup'
import type { createAdminRepository } from './database/adminRepository'

type Admins = Pick<ReturnType<typeof createAdminRepository>, 'createFirstAdmin'>
const currencies: readonly SetupInput['currency'][] = ['EGP', 'SAR', 'AED', 'USD', 'EUR', 'GBP']
const fields = new Set([
  'username',
  'displayName',
  'password',
  'storeNameAr',
  'storeNameEn',
  'address',
  'phone',
  'taxNumber',
  'currency'
])

function parseInput(input: unknown) {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).some((key) => !fields.has(key))
  )
    throw new Error('INVALID_INPUT')
  const data = input as Record<string, unknown>
  function field(key: string, limit: number): string {
    const value = Object.prototype.hasOwnProperty.call(data, key) ? data[key] : ''
    if (
      typeof value !== 'string' ||
      value.length > limit ||
      /[\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(value)
    )
      throw new Error('INVALID_INPUT')
    return value.trim()
  }
  const username = field('username', 100)
  const displayName = field('displayName', 100)
  const password = data.password
  const nameAr = field('storeNameAr', 150)
  const nameEn = field('storeNameEn', 150)
  const currency = currencies.find((code) => code === data.currency)
  if (
    !username ||
    !displayName ||
    (!nameAr && !nameEn) ||
    !currency ||
    typeof password !== 'string' ||
    password.length > 1024 ||
    !password.trim() ||
    Array.from(password).length < 15 ||
    Buffer.byteLength(password, 'utf8') > 1024 ||
    /[\uD800-\uDFFF]/u.test(password)
  ) {
    throw new Error('INVALID_INPUT')
  }
  return {
    admin: { username, displayName, password },
    store: {
      nameAr,
      nameEn,
      currency,
      address: field('address', 300),
      phone: field('phone', 40),
      taxNumber: field('taxNumber', 60)
    }
  }
}

// Compare the actual main frame with a URL chosen by main, never by the renderer.
export function allowedPage(actual: string, expected: string): boolean {
  try {
    const a = new URL(actual)
    const b = new URL(expected)
    a.hash = ''
    b.hash = ''
    return a.href === b.href
  } catch {
    return false
  }
}

export function createSetupHandlers<Event>(
  trusted: (event: Event) => boolean,
  read: () => SetupState,
  admins: Admins
) {
  let busy = false

  function getStartupState(event: Event): SetupResult {
    try {
      if (!trusted(event)) return { ok: false, code: 'FORBIDDEN' }
      return { ok: true, state: read() }
    } catch {
      return { ok: false, code: 'SETUP_FAILED' }
    }
  }

  async function completeSetup(event: Event, input: unknown): Promise<SetupResult> {
    const current = getStartupState(event)
    if (!current.ok) return current
    if (current.state.screen !== 'setup') return { ok: false, code: 'SETUP_CLOSED' }
    if (busy) return { ok: false, code: 'BUSY' }
    busy = true
    try {
      const { admin, store } = parseInput(input)
      await admins.createFirstAdmin(admin, store, () => trusted(event))
      return { ok: true, state: { screen: 'login' } }
    } catch (error) {
      if (error instanceof Error && error.message === 'SETUP_REQUEST_EXPIRED') {
        return { ok: false, code: 'FORBIDDEN' }
      }
      if (error instanceof Error && error.message === 'INVALID_INPUT') {
        return { ok: false, code: 'INVALID_INPUT' }
      }
      if (error instanceof Error && error.message === 'SETUP_ALREADY_COMPLETED') {
        return { ok: false, code: 'SETUP_CLOSED' }
      }
      return { ok: false, code: 'SETUP_FAILED' }
    } finally {
      busy = false
    }
  }
  return { getStartupState, completeSetup }
}
