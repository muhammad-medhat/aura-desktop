import { useEffect, useState } from 'react'
import { RefreshCw, Search, ShieldCheck, ShieldAlert, ShieldOff } from 'lucide-react'
import { actions, outcomes } from '../../../../shared/audit'
import type { AuditBridge, AuditFilter, AuditEntry, Action, Outcome } from '../../../../shared/audit'
import { useLanguage } from '../../contexts/LanguageContext'
import './audit.css'

declare global { interface Window { readonly auraAudit: AuditBridge } }

const copy = {
  en: {
    title:'Security log', note:'Read-only history of account and session activity. Times are local.',
    search:'Search usernames', events:'All events', results:'All results', refresh:'Refresh',
    when:'Date and time', what:'Event', who:'Performed by', target:'Account', status:'Result',
    login:'Sign in', logout:'Sign out', ended:'Session ended', lockManual:'Manual lock',
    lockIdle:'Inactivity lock', lockSystem:'System lock', unlock:'Unlock', password:'Password change',
    create:'Account created', edit:'Account edited', activate:'Account activated', deactivate:'Account deactivated',
    reset:'Password reset', success:'Success', failure:'Failed', blocked:'Blocked',
    manager:'Manager', cashier:'Cashier', newer:'Newer', older:'Older', page:'Page',
    empty:'No matching events.', error:'Could not load the security log. Refresh to try again.', loading:'Loading events…'
  },
  ar: {
    title:'سجل الأمان', note:'سجل للقراءة فقط لأنشطة الحسابات والجلسات. الأوقات بالتوقيت المحلي.',
    search:'ابحث باسم المستخدم', events:'كل الأحداث', results:'كل النتائج', refresh:'تحديث',
    when:'التاريخ والوقت', what:'الحدث', who:'المنفّذ', target:'الحساب المعني', status:'النتيجة',
    login:'تسجيل الدخول', logout:'تسجيل الخروج', ended:'انتهاء الجلسة', lockManual:'قفل يدوي',
    lockIdle:'قفل لعدم النشاط', lockSystem:'قفل النظام', unlock:'فتح القفل', password:'تغيير كلمة المرور',
    create:'إنشاء حساب', edit:'تعديل حساب', activate:'تفعيل حساب', deactivate:'تعطيل حساب',
    reset:'إعادة تعيين كلمة المرور', success:'نجاح', failure:'فشل', blocked:'محظور',
    manager:'مدير', cashier:'كاشير', newer:'الأحدث', older:'الأقدم', page:'صفحة',
    empty:'لا توجد أحداث مطابقة.', error:'تعذّر تحميل سجل الأمان. اضغط على تحديث للمحاولة مجددًا.', loading:'جارٍ التحميل…'
  }
}

export default function AuditLog(): React.JSX.Element {
  const { language } = useLanguage()
  const t = copy[language]
  const [filter,setFilter] = useState<AuditFilter>({})
  const [history,setHistory] = useState<number[]>([])
  const [rows,setRows] = useState<AuditEntry[]>([])
  const [more,setMore] = useState(false)
  const [state,setState] = useState<'loading'|'error'|'ready'>('loading')
  const date = new Intl.DateTimeFormat(language === 'ar' ? 'ar-EG' : 'en-GB',
    {day:'2-digit',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit'})
  function reset(patch: AuditFilter = {}): void {
    setFilter(old => ({...old,...patch}))
    setHistory([])
  }
  useEffect(() => {
    let active = true
    setState('loading')
    async function load(): Promise<void> {
      try {
        const result = await window.auraAudit.list({...filter,before:history[history.length-1]})
        if (!active) return
        if (!result.ok) return setState('error')
        setRows(result.rows)
        setMore(result.more)
        setState('ready')
      } catch { if (active) setState('error') }
    }
    const timer = setTimeout(() => void load(),150)
    return () => { active = false; clearTimeout(timer) }
  }, [filter,history])

  return <section className="audit">
    <header><div><h1>{t.title}</h1><p>{t.note}</p></div>
      <button onClick={()=>reset()}><RefreshCw size={16}/>{t.refresh}</button>
    </header>
    <div className="audit-panel">
      <div className="audit-filters">
        <label><Search size={17}/><input type="search" maxLength={100} aria-label={t.search}
          placeholder={t.search} value={filter.search ?? ''} onChange={e=>reset({search:e.target.value})}/></label>
        <select aria-label={t.events} value={filter.action ?? ''}
          onChange={e=>reset({action:(e.target.value || undefined) as Action | undefined})}>
          <option value="">{t.events}</option>
          {actions.map(a=><option key={a} value={a}>{t[a]}</option>)}
        </select>
        <select aria-label={t.results} value={filter.outcome ?? ''}
          onChange={e=>reset({outcome:(e.target.value || undefined) as Outcome | undefined})}>
          <option value="">{t.results}</option>
          {outcomes.map(o=><option key={o} value={o}>{t[o]}</option>)}
        </select>
      </div>
      {state !== 'ready' || !rows.length ?
        <div className="audit-message" role={state==='error'?'alert':'status'}>{state==='ready'?t.empty:t[state]}</div> :
        <>
          <table aria-label={t.title}>
            <thead><tr><th>{t.when}</th><th>{t.what}</th><th>{t.who}</th><th>{t.target}</th><th>{t.status}</th></tr></thead>
            <tbody>{rows.map(row=>{
              const Icon = row.outcome==='success' ? ShieldCheck : row.outcome==='failure' ? ShieldAlert : ShieldOff
              return <tr key={row.id}>
                <td><time dateTime={row.createdAt}>{date.format(new Date(row.createdAt))}</time></td>
                <td><strong>{t[row.action]}</strong>
                  {row.newRole && <small>{row.oldRole && row.oldRole!==row.newRole ?
                    t[row.oldRole] + (language==='ar'?' ← ':' → ') : ''}{t[row.newRole]}</small>}
                </td>
                <td><bdi>{row.actor ?? '—'}</bdi>{row.actorId && <small dir="ltr">#{row.actorId}</small>}</td>
                <td><bdi>{row.target ?? '—'}</bdi>{row.targetId && <small dir="ltr">#{row.targetId}</small>}</td>
                <td><span className={'audit-'+row.outcome}><Icon size={15}/>{t[row.outcome]}</span></td>
              </tr>
            })}</tbody>
          </table>
          <footer>
            <button disabled={!history.length} onClick={()=>setHistory(history.slice(0,-1))}>{t.newer}</button>
            <span>{t.page} {history.length+1}</span>
            <button disabled={!more} onClick={()=>setHistory([...history,rows[rows.length-1].id])}>{t.older}</button>
          </footer>
        </>}
    </div>
  </section>
}
