import { useState } from 'react'
import { UsersRound, ShieldCheck } from 'lucide-react'
import { useAuth } from '../contexts/AuthContext'
import { useLanguage } from '../contexts/LanguageContext'
import StaffAccounts from '../features/staff/StaffAccounts'
import AuditLog from '../features/audit/AuditLog'

export default function Settings(): React.JSX.Element {
  const { can } = useAuth()
  const { language } = useLanguage()
  const [audit,setAudit] = useState(false)
  const ar = language === 'ar'
  if (!can('users.manage')) {
    return <p role="alert">{ar ? 'لا تملك صلاحية إدارة الحسابات.' : 'Account management requires administrator access.'}</p>
  }
  if (!can('audit.view')) return <StaffAccounts />
  return <>
    <nav className="settings-sections" aria-label={ar ? 'الإعدادات' : 'Settings'}>
      <button aria-pressed={!audit} onClick={() => setAudit(false)}><UsersRound size={18}/>{ar ? 'الموظفون' : 'Staff'}</button>
      <button aria-pressed={audit} onClick={() => setAudit(true)}><ShieldCheck size={18}/>{ar ? 'سجل الأمان' : 'Security log'}</button>
    </nav>
    {audit ? <AuditLog /> : <StaffAccounts />}
  </>
}
