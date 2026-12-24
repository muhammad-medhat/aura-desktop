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

export const navigationItems = [
  {
    id: 'dashboard',
    label: 'Dashboard',
    icon: LayoutDashboard
  },
  {
    id: 'pos',
    label: 'Point of Sale',
    icon: ShoppingCart
  },
  {
    id: 'products',
    label: 'Products',
    icon: Package
  },
  {
    id: 'inventory',
    label: 'Inventory',
    icon: Warehouse
  },
  {
    id: 'invoices',
    label: 'Invoices',
    icon: Receipt
  },
  {
    id: 'reports',
    label: 'Reports',
    icon: ChartColumn
  },
  {
    id: 'settings',
    label: 'Settings',
    icon: Settings
  }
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
  return (
    <aside id="app-sidebar" className="sidebar">
      <div className="sidebar-brand">
        <Store size={32} aria-hidden="true" />

        <div>
          <h2>Aura POS</h2>
          <span>Retail Management</span>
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
              aria-label={item.label}
              title={isCollapsed ? item.label : undefined}
              onClick={() => onNavigate(item.id)}
            >
              <Icon size={20} strokeWidth={1.8} aria-hidden="true" />

              <span>{item.label}</span>
            </button>
          )
        })}
      </nav>
      <div className="sidebar-footer">Aura POS v1.0.0</div>
    </aside>
  )
}
