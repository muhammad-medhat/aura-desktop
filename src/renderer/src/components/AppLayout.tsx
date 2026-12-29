import { useState, useEffect } from 'react'
import type { ReactNode } from 'react'
import Sidebar from './Sidebar'
import { useLanguage } from '../contexts/LanguageContext'
import type { PageId } from '../routing/routes'
import Header from './Header'

interface AppLayoutProps {
  allowed: readonly PageId[]
  activePage: PageId
  onNavigate: (page: PageId) => void
  children: ReactNode
}

export default function AppLayout({
  allowed,
  activePage,
  onNavigate,
  children
}: AppLayoutProps): React.JSX.Element {
  const [isCollapsed, setIsCollapsed] = useState<boolean>(() => {
    return localStorage.getItem('sidebarCollapsed') === 'true'
  })

  useEffect(() => {
    localStorage.setItem('sidebarCollapsed', String(isCollapsed))
  }, [isCollapsed])

  const toggleSidebar = (): void => {
    setIsCollapsed((previous) => !previous)
  }

  const { t } = useLanguage()

  const title = t(activePage)
  return (
    <div className={`app-layout ${isCollapsed ? 'collapsed' : ''}`}>
      <Sidebar allowed={allowed} activePage={activePage} onNavigate={onNavigate} isCollapsed={isCollapsed} />

      <div className="app-main">
        <Header title={title} isCollapsed={isCollapsed} onToggleSidebar={toggleSidebar} />

        <main className="app-content">{children}</main>
      </div>
    </div>
  )
}
