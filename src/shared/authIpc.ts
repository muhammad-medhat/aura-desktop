import type { AuthFailure } from './auth'

export const authChannels = Object.freeze({
  changePassword: 'aura:auth:change-password',
  login: 'aura:auth:login',
  logout: 'aura:auth:logout',
  getSession: 'aura:auth:session',
  lock: 'aura:auth:lock',
  unlock: 'aura:auth:unlock',
  getPermissions: 'aura:auth:permissions',
  sessionChanged: 'aura:auth:session-changed'
})

// Public action names only. The main process owns all authorization rules.
export const permissionNames = Object.freeze([
  'dashboard.basic',
  'dashboard.full',
  'products.lookup',
  'products.manage',
  'products.cost',
  'categories.manage',
  'units.manage',
  'variants.manage',
  'barcodes.manage',
  'inventory.view',
  'inventory.adjust',
  'inventory.lowStock',
  'sales.create',
  'sales.discount',
  'sales.return',
  'sales.refund',
  'sales.credit',
  'invoices.own',
  'invoices.all',
  'invoices.print',
  'customers.lookup',
  'customers.manage',
  'suppliers.manage',
  'suppliers.balances',
  'purchases.manage',
  'purchases.return',
  'purchases.refund',
  'expenses.manage',
  'expenses.financial',
  'expenses.void',
  'reports.view',
  'reports.advanced',
  'language.change',
  'theme.change',
  'settings.manage',
  'users.manage',
  'audit.view',
  'permissions.manage',
  'backup.manage',
] as const)

export type Permission = (typeof permissionNames)[number]

export type PermissionsResult =
  | { readonly ok: true; readonly permissions: readonly Permission[] }
  | AuthFailure
