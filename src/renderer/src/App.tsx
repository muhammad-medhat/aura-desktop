import { useState } from 'react'
import AppLayout from './components/AppLayout'
import type { PageId } from './components/Sidebar'
import { useLanguage } from './contexts/LanguageContext'

function App(): React.JSX.Element {
  const [activePage, setActivePage] = useState<PageId>('dashboard')

  const { t } = useLanguage()

  return (
    <AppLayout activePage={activePage} onNavigate={setActivePage}>
      <h1>{t(activePage)}</h1>

      {activePage === 'dashboard' ? <p>{t('welcome')}</p> : <p>{t('underDevelopment')}</p>}
    </AppLayout>
  )
}

export default App
