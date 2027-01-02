import type { AuthenticatedUser, UserRole } from '../../shared/auth'
import type { Feature } from '../../shared/editions'
import type { createPolicy } from '../editionPolicy'
import type { AuthService } from './authService'

type Policy = ReturnType<typeof createPolicy>
type Source = Pick<AuthService, 'getStateForAuthorization'>

const staff: readonly UserRole[] = ['admin', 'manager', 'cashier']
const management: readonly UserRole[] = ['admin', 'manager']
const admin: readonly UserRole[] = ['admin']

// Each action requires both its edition feature and an allowed role.
const rules = {
  'dashboard.basic': ['dashboard', staff],
  'dashboard.full': ['dashboard', management],
  'products.lookup': ['products', staff],
  'products.manage': ['products', management],
  'products.cost': ['products', management],
  'categories.manage': ['categories', management],
  'units.manage': ['units', management],
  'variants.manage': ['variants', management],
  'barcodes.manage': ['barcodes', management],
  'inventory.view': ['inventory', management],
  'inventory.adjust': ['manualStock', management],
  'inventory.lowStock': ['lowStock', management],
  'sales.create': ['sales', staff],
  'sales.discount': ['sales', management],
  'sales.return': ['salesReturns', management],
  'sales.refund': ['salesReturns', management],
  'sales.credit': ['creditSales', management],
  'invoices.own': ['invoices', staff],
  'invoices.all': ['invoices', management],
  'invoices.print': ['printing', staff],
  'customers.lookup': ['customers', staff],
  'customers.manage': ['customers', management],
  'suppliers.manage': ['suppliers', management],
  'suppliers.balances': ['supplierBalances', management],
  'purchases.manage': ['purchases', management],
  'purchases.return': ['purchases', management],
  'purchases.refund': ['purchases', management],
  'expenses.manage': ['expenses', management],
  'expenses.financial': ['expenses', management],
  'expenses.void': ['expenses', management],
  'reports.view': ['reports', management],
  'reports.advanced': ['advancedReports', management],
  'language.change': ['languages', staff],
  'theme.change': ['themes', staff],
  'settings.manage': ['settings', admin],
  'users.manage': ['settings', admin],
  'audit.view': ['securityAudit', admin],
  'permissions.manage': ['advancedPermissions', admin],
  'backup.manage': ['backupRestore', admin]
} as const satisfies Record<string, readonly [Feature, readonly UserRole[]]>

export type Permission = keyof typeof rules

export function createPermissionService(auth: Source, access: Policy) {
  function current(): AuthenticatedUser | null {
    const state = auth.getStateForAuthorization()
    return state.status === 'authenticated' && !state.mustChangePassword ? state.user : null
  }

  function allowed(user: AuthenticatedUser, key: Permission): boolean {
    if (typeof key !== 'string' || !Object.prototype.hasOwnProperty.call(rules, key)) {
      return false
    }
    const [feature, roles] = rules[key]
    // The checkout projection contains barcodes, unit details and availability.
    if (key === 'products.lookup' && (
      !access.info.features.barcodes || !access.info.features.variants ||
      !access.info.features.units || !access.info.features.inventory
    )) return false
    return roles.includes(user.role) && access.info.features[feature] === true
  }

  function can(key: Permission): boolean {
    const user = current()
    return user !== null && allowed(user, key)
  }

  function requirePermission(key: Permission): AuthenticatedUser {
    const user = current()
    if (!user || !allowed(user, key)) throw new Error('FORBIDDEN')
    return user
  }

  function list(): readonly Permission[] {
    const user = current()
    const keys = Object.keys(rules) as Permission[]
    return Object.freeze(user ? keys.filter(key => allowed(user, key)) : [])
  }

  // Supply the balance and customer from trusted checkout data.
  function requireCheckout(balanceMinor: number, customerId: number | null) {
    const user = requirePermission('sales.create')
    if (balanceMinor > 0 && !allowed(user, 'sales.credit')) throw new Error('FORBIDDEN')
    access.checkCheckout(balanceMinor, customerId)
    return user
  }

  // The main process must read the invoice owner's ID from SQLite.
  function requireInvoice(ownerId: number, print = false) {
    const user = requirePermission('invoices.own')
    if (!Number.isSafeInteger(ownerId) || ownerId < 1 ||
        (user.id !== ownerId && !allowed(user, 'invoices.all')) ||
        (print && !allowed(user, 'invoices.print'))) {
      throw new Error('FORBIDDEN')
    }
    return user
  }

  return Object.freeze({ can, requirePermission, list, requireCheckout, requireInvoice })
}

export type PermissionService = ReturnType<typeof createPermissionService>
