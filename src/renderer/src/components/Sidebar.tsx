import {
  LayoutDashboard,
  ShoppingCart,
  Package,
  Warehouse,
  Receipt,
  ChartColumn,
  Settings,
  Store
} from 'lucide-react'

import type { PageId } from '../routing/routes'
import { useLanguage } from '../contexts/LanguageContext'

const icons: Record<PageId, typeof Store> = {
  dashboard: LayoutDashboard, pos: ShoppingCart, products: Package,
  inventory: Warehouse, invoices: Receipt, reports: ChartColumn, settings: Settings
}

interface SidebarProps {
  allowed: readonly PageId[]
  activePage: PageId
  onNavigate: (page: PageId) => void
  isCollapsed: boolean
}

export default function Sidebar({
  allowed,
  activePage,
  onNavigate,
  isCollapsed
}: SidebarProps): React.JSX.Element {
  const { t } = useLanguage()

  return (
    <aside id="app-sidebar" className="sidebar">
      <div className="sidebar-brand">
        <Store size={32} aria-hidden="true" />

        <div>
          <h2>Aura POS</h2>
          <span>{t('retailManagement')}</span>
        </div>
      </div>

      <nav className="sidebar-nav">
        {allowed.map((id) => {
          const Icon = icons[id]

          return (
            <button
              key={id}
              className={activePage === id ? 'active' : ''}
              aria-current={activePage === id ? 'page' : undefined}
              aria-label={t(id)}
              title={isCollapsed ? t(id) : undefined}
              onClick={() => onNavigate(id)}
            >
              <Icon size={20} strokeWidth={1.8} aria-hidden="true" />

              <span>{t(id)}</span>
            </button>
          )
        })}
      </nav>

      <div className="sidebar-footer">Aura POS v1.0.0</div>
    </aside>
  )
}
