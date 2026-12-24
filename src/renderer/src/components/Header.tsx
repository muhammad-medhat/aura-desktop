import { CircleUserRound, PanelLeftClose, PanelLeftOpen } from 'lucide-react'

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
  return (
    <header className="app-header">
      <div className="header-start">
        <button
          type="button"
          className="sidebar-toggle"
          onClick={onToggleSidebar}
          aria-label={isCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          aria-expanded={!isCollapsed}
          aria-controls="app-sidebar"
        >
          {isCollapsed ? (
            <PanelLeftOpen size={22} aria-hidden="true" />
          ) : (
            <PanelLeftClose size={22} aria-hidden="true" />
          )}
        </button>

        <h2>{title}</h2>
      </div>

      <div className="header-user">
        <CircleUserRound size={24} aria-hidden="true" />
        <span>Administrator</span>
      </div>
    </header>
  )
}
