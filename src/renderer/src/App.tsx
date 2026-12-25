import { useState } from 'react'
import type { ComponentType } from 'react'

import AppLayout from './components/AppLayout'
import type { PageId } from './components/Sidebar'

import Dashboard from './pages/Dashboard'
import POS from './pages/POS'
import Products from './pages/Products'
import Inventory from './pages/Inventory'
import Invoices from './pages/Invoices'
import Reports from './pages/Reports'
import Settings from './pages/Settings'

const pages: Record<PageId, ComponentType> = {
  dashboard: Dashboard,
  pos: POS,
  products: Products,
  inventory: Inventory,
  invoices: Invoices,
  reports: Reports,
  settings: Settings
}

function App(): React.JSX.Element {
  const [activePage, setActivePage] = useState<PageId>('dashboard')

  const ActivePage = pages[activePage]

  return (
    <AppLayout activePage={activePage} onNavigate={setActivePage}>
      <ActivePage />
    </AppLayout>
  )
}

export default App
