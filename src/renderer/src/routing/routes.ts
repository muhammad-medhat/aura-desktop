import type { Permission, SessionState } from '../../../shared/auth'
import type { Feature } from '../../../shared/editions'

// Keep this order for the sidebar and the first available landing page.
export const routes = {
  dashboard: ['dashboard.basic', 'dashboard'],
  pos: ['sales.create', 'sales'],
  products: ['products.manage', 'products'],
  inventory: ['inventory.view', 'inventory'],
  invoices: ['invoices.own', 'invoices'],
  reports: ['reports.view', 'reports'],
  settings: ['settings.manage', 'settings']
} as const satisfies Record<string, readonly [Permission, Feature]>

export type PageId = keyof typeof routes
export const pageIds = Object.freeze(Object.keys(routes) as PageId[])

type Access = {
  status: SessionState['status'] | 'loading' | 'error'
  session: SessionState | null
  permissions: readonly Permission[]
}

export function allowedPages(auth: Access, enabled: (key: Feature) => boolean, now: number): PageId[] {
  const session = auth.session
  if (auth.status !== 'authenticated' || session?.status !== 'authenticated' || session.mustChangePassword ||
      !Number.isSafeInteger(session.user?.id) || session.user.id <= 0 ||
      !Number.isSafeInteger(session.expiresAt) || session.expiresAt <= now ||
      !Array.isArray(auth.permissions)) return []

  return pageIds.filter(id => {
    const [permission, feature] = routes[id]
    return auth.permissions.includes(permission) && enabled(feature) === true
  })
}

export function resolvePage(hash: string, allowed: readonly PageId[]) {
  const home = allowed[0]
  if (!home) return { kind: 'empty' } as const
  if (hash === '' || hash === '#/') return { kind: 'page', page: home } as const
  const page = pageIds.find(id => hash === '#/' + id)
  if (!page) return { kind: 'unknown', home } as const
  if (!allowed.includes(page)) return { kind: 'denied', home } as const
  return { kind: 'page', page } as const
}
