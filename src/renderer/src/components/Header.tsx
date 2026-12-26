import {
  CircleUserRound,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Languages,
  Sun,
  Moon
} from 'lucide-react'

import { useLanguage } from '../contexts/LanguageContext'
import { useTheme } from '../contexts/ThemeContext'
import EditionBadge from './EditionBadge'

interface HeaderProps {
  title: string
  isCollapsed: boolean
  onToggleSidebar: () => void
}

export default function Header({
  title,
  isCollapsed,
  onToggleSidebar
}: HeaderProps): React.JSX.Element {
  const { language, isRTL, toggleLanguage, t } = useLanguage()
  const { isDark, toggleTheme } = useTheme()

  const OpenIcon = isRTL ? PanelRightOpen : PanelLeftOpen
  const CloseIcon = isRTL ? PanelRightClose : PanelLeftClose

  const SidebarIcon = isCollapsed ? OpenIcon : CloseIcon

  return (
    <header className="app-header">
      <div className="header-start">
        <button
          type="button"
          className="sidebar-toggle"
          onClick={onToggleSidebar}
          aria-label={isCollapsed ? t('expandSidebar') : t('collapseSidebar')}
          aria-expanded={!isCollapsed}
          aria-controls="app-sidebar"
        >
          <SidebarIcon size={22} aria-hidden="true" />
        </button>

        <h2>{title}</h2>
        <EditionBadge />
      </div>

      <div className="header-actions">
        {/* Theme switcher */}
        <button
          type="button"
          className="theme-switcher"
          onClick={toggleTheme}
          title={isDark ? t('switchToLight') : t('switchToDark')}
          aria-label={isDark ? t('switchToLight') : t('switchToDark')}
        >
          {isDark ? <Sun size={21} aria-hidden="true" /> : <Moon size={21} aria-hidden="true" />}
        </button>

        {/* Language switcher */}
        <button
          type="button"
          className="language-switcher"
          onClick={toggleLanguage}
          title={t('switchLanguage')}
        >
          <Languages size={20} aria-hidden="true" />

          <span lang={language === 'ar' ? 'en' : 'ar'}>
            {language === 'ar' ? 'English' : 'العربية'}
          </span>
        </button>

        {/* User information */}
        <div className="header-user">
          <CircleUserRound size={24} aria-hidden="true" />
          <span>{t('administrator')}</span>
        </div>
      </div>
    </header>
  )
}
