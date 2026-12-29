import type { Edition, EditionInfo, Feature } from '../shared/editions'

const minimum = {
  dashboard: 'standard', products: 'standard', categories: 'standard',
  units: 'standard', variants: 'standard', barcodes: 'standard',
  inventory: 'standard', manualStock: 'standard', lowStock: 'standard',
  sales: 'standard', invoices: 'standard', printing: 'standard',
  salesReturns: 'standard', customers: 'standard', reports: 'standard',
  settings: 'standard', languages: 'standard', themes: 'standard',
  backupRestore: 'standard',
  suppliers: 'pro', purchases: 'pro', supplierBalances: 'pro',
  creditSales: 'pro', expenses: 'pro', advancedReports: 'pro',
  advancedPermissions: 'pro', securityAudit: 'pro'
} as const satisfies Record<Feature, Edition>

export function createPolicy(packaged: boolean, preview?: string) {
  // Replace this decision with verified local license data before selling Pro.
  const edition: Edition = !packaged && preview === 'pro' ? 'pro' : 'standard'
  const features = {} as Record<Feature, boolean>
  for (const key of Object.keys(minimum) as Feature[]) {
    features[key] = minimum[key] === 'standard' || edition === 'pro'
  }
  const info: EditionInfo = Object.freeze({ edition, features: Object.freeze(features) })

  function requireFeature(key: Feature): void {
    if (features[key] !== true) throw new Error('FEATURE_UNAVAILABLE')
  }

  // The checkout service supplies the balance calculated from trusted database rows.
  function checkCheckout(balanceMinor: number, customerId: number | null): void {
    requireFeature('sales')
    if (!Number.isSafeInteger(balanceMinor) || balanceMinor < 0) {
      throw new Error('INVALID_BALANCE')
    }
    if (balanceMinor > 0) {
      requireFeature('creditSales')
      if (customerId === null || !Number.isSafeInteger(customerId) || customerId <= 0) {
        throw new Error('CUSTOMER_REQUIRED')
      }
    }
  }

  function guard<A extends unknown[], R>(key: Feature, action: (...args: A) => R) {
    return (...args: A): R => {
      requireFeature(key)
      return action(...args)
    }
  }

  return Object.freeze({ info, requireFeature, checkCheckout, guard })
}
