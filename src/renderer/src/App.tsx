import { useState } from 'react'
import AppLayout from './components/AppLayout'
import { navigationItems } from './components/Sidebar'
import type { PageId } from './components/Sidebar'

function App(): React.JSX.Element {
  const [activePage, setActivePage] = useState<PageId>('dashboard')

  const pageTitle = navigationItems.find((item) => item.id === activePage)?.label

  return (
    <AppLayout activePage={activePage} onNavigate={setActivePage}>
      <h1>{pageTitle}</h1>

      {activePage === 'dashboard' ? (
        <p>Welcome to Aura POS</p>
      ) : (
        <p>This module is under development.</p>
      )}
    </AppLayout>
  )
}

export default App
