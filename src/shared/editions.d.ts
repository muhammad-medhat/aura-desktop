export type Edition = 'standard' | 'pro'
export type Feature =
  | 'dashboard' | 'products' | 'categories' | 'units' | 'variants' | 'barcodes'
  | 'inventory' | 'manualStock' | 'lowStock' | 'sales' | 'invoices'
  | 'printing' | 'salesReturns' | 'customers' | 'reports' | 'settings'
  | 'languages' | 'themes' | 'backupRestore'
  | 'suppliers' | 'purchases' | 'supplierBalances' | 'creditSales'
  | 'expenses' | 'advancedReports' | 'advancedPermissions' | 'securityAudit'

export interface EditionInfo {
  readonly edition: Edition
  readonly features: Readonly<Record<Feature, boolean>>
}

export interface EditionBridge {
  getInfo: () => Promise<EditionInfo>
}
