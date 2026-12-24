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

import { useLanguage } from '../contexts/LanguageContext'

export const navigationItems = [
  { id: 'dashboard', icon: LayoutDashboard },
  { id: 'pos', icon: ShoppingCart },
  { id: 'products', icon: Package },
  { id: 'inventory', icon: Warehouse },
  { id: 'invoices', icon: Receipt },
  { id: 'reports', icon: ChartColumn },
  { id: 'settings', icon: Settings }
] as const

export type PageId = (typeof navigationItems)[number]['id']

interface SidebarProps {
  activePage: PageId
  onNavigate: (page: PageId) => void
  isCollapsed: boolean
}

export default function Sidebar({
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
        {navigationItems.map((item) => {
          const Icon = item.icon

          return (
            <button
              key={item.id}
              className={activePage === item.id ? 'active' : ''}
              aria-current={activePage === item.id ? 'page' : undefined}
              aria-label={t(item.id)}
              title={isCollapsed ? t(item.id) : undefined}
              onClick={() => onNavigate(item.id)}
            >
              <Icon size={20} strokeWidth={1.8} aria-hidden="true" />

              <span>{t(item.id)}</span>
            </button>
          )
        })}
      </nav>

      <div className="sidebar-footer">Aura POS v1.0.0</div>
    </aside>
  )
}
