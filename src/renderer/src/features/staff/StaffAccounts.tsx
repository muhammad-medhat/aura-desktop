import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { KeyRound, Pencil, Power, Search, UserPlus, UsersRound } from 'lucide-react'
import type { Staff, StaffBridge, StaffError, StaffResult } from '../../../../shared/staff'
import { passwordIssue } from '../../../../shared/passwordChange'
import { useLanguage } from '../../contexts/LanguageContext'
import { staffText } from './staffText'
import './staff.css'

declare global {
  interface Window { readonly auraStaff: StaffBridge }
}

type Action = { kind: 'create' } | { kind: 'edit' | 'reset' | 'activate' | 'deactivate'; user: Staff }
type Problem = StaffError | 'mismatch'

export default function StaffAccounts(): React.JSX.Element {
  const { language } = useLanguage()
  const t = staffText[language]
  const [users, setUsers] = useState<Staff[]>([])
  const [loading, setLoading] = useState(true)
  const [reload, setReload] = useState(0)
  const [filter, setFilter] = useState('')
  const [query, setQuery] = useState('')
  const [action, setAction] = useState<Action | null>(null)
  const [error, setError] = useState<Problem | null>(null)
  const [saved, setSaved] = useState(false)
  const [busy, setBusy] = useState(false)
  const submitting = useRef(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const user = action && action.kind !== 'create' ? action.user : undefined
  const kind = action?.kind

  useEffect(() => {
    let live = true
    setLoading(true)
    setError(null)
    async function load(): Promise<void> {
      try {
        const result = await window.auraStaff.list()
        if (!live) return
        if (result.ok) setUsers(result.users)
        else setError(result.code)
      } catch {
        if (live) setError('FAILED')
      } finally {
        if (live) setLoading(false)
      }
    }
    void load()
    return () => { live = false }
  }, [reload])

  useEffect(() => {
    if (!action) return
    const el = dialog.current!
    el.showModal()
    function clear(): void {
      el.querySelectorAll<HTMLInputElement>('input[type=password]').forEach(input => { input.value = '' })
    }
    window.addEventListener('blur',clear)
    return () => { window.removeEventListener('blur',clear); clear(); el.close() }
  }, [action])

  function open(next: Action): void {
    setError(null)
    setSaved(false)
    setAction(next)
  }
  function close(): void {
    if (submitting.current) return
    if (error === 'STALE' || error === 'FORBIDDEN') setReload(n => n + 1)
    setAction(null)
    setError(null)
  }

  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    if (!action || submitting.current) return
    const form = event.currentTarget
    const data = new FormData(form)
    const read = (key: string): string => String(data.get(key) ?? '')
    const username = read('username').trim()
    const displayName = read('displayName').trim()
    const role: Staff['role'] = read('role') === 'manager' ? 'manager' : 'cashier'
    const password = read('password')
    if ((kind === 'create' || kind === 'edit') && (!username || !displayName)) return setError('INVALID')
    if (kind === 'create' || kind === 'reset') {
      if (passwordIssue('', password, user?.username ?? username)) return setError('WEAK')
      if (password !== read('confirm')) return setError('mismatch')
    }
    submitting.current = true
    setBusy(true)
    setError(null)
    form.querySelectorAll<HTMLInputElement>('input[type=password]').forEach(input => { input.value = '' })
    try {
      const api = window.auraStaff
      let result: StaffResult
      switch (action.kind) {
        case 'create': result = await api.create({ username, displayName, role, password }); break
        case 'edit': result = await api.edit({ id: action.user.id, username, displayName, role }); break
        case 'reset': result = await api.resetPassword({ id: action.user.id, password }); break
        default: result = await api.setActive({ id: action.user.id, active: action.kind === 'activate' })
      }
      if (!result.ok) return setError(result.code)
      setUsers(result.users)
      setAction(null)
      setSaved(true)
      if (kind === 'create' || kind === 'edit') { setQuery(''); setFilter('') }
    } catch { setError('FAILED') }
    finally { submitting.current = false; setBusy(false) }
  }

  const visible = users.filter(row => (!filter || row.role === filter) &&
    (row.displayName + ' ' + row.username).toLowerCase().includes(query.trim().toLowerCase()))
  const date = new Intl.DateTimeFormat(language === 'ar' ? 'ar-EG' : 'en-GB', { dateStyle: 'medium' })
  return (
    <section className="staff" aria-labelledby="staff-title">
      <div className="staff-heading">
        <div><h1 id="staff-title">{t.title}</h1><p>{t.intro}</p></div>
        <button className="staff-primary" disabled={loading || !!error} onClick={() => open({kind:'create'})}>
          <UserPlus size={18}/>{t.create}
        </button>
      </div>
      {saved && <p role="status" className="staff-success">{t.saved}</p>}
      {loading ? <p role="status">{t.loading}</p> : error && !action ?
        <div role="alert">{t[error]} <button onClick={() => setReload(n => n+1)}>{t.retry}</button></div> :
        <div className="staff-card">
          <div className="staff-tools">
            <label><Search size={18}/><input type="search" placeholder={t.search} aria-label={t.search}
              value={query} onChange={e=>setQuery(e.target.value)}/></label>
            <select value={filter} aria-label={t.role} onChange={e=>setFilter(e.target.value)}>
              <option value="">{t.all}</option><option value="manager">{t.manager}</option>
              <option value="cashier">{t.cashier}</option>
            </select>
          </div>
          {visible.length === 0 ? <div className="staff-empty"><UsersRound size={34}/>
            <p>{users.length ? t.noMatch : t.empty}</p></div> :
            <table>
              <thead><tr><th>{t.person}</th><th>{t.role}</th><th>{t.status}</th>
                <th className="staff-date">{t.last}</th><th>{t.actions}</th></tr></thead>
              <tbody>{visible.map(row => {
                const toggle = row.active ? 'deactivate' : 'activate'
                return <tr key={row.id}>
                  <td><strong><bdi>{row.displayName}</bdi></strong><small><bdi>{row.username}</bdi></small>
                    {row.mustChangePassword && <small className="staff-temporary">{t.temporary}</small>}</td>
                  <td>{t[row.role]}</td>
                  <td><span className={row.active ? 'staff-on' : 'staff-off'}>{row.active ? t.active : t.disabled}</span></td>
                  <td className="staff-date">{row.lastLogin ? date.format(new Date(row.lastLogin.replace(' ','T') + 'Z')) : t.never}</td>
                  <td><div className="staff-actions">{(['edit','reset',toggle] as const).map(op => {
                    const Icon = op === 'edit' ? Pencil : op === 'reset' ? KeyRound : Power
                    return <button key={op} title={t[op]} className={'staff-' + op}
                      aria-label={t[op] + ' ' + row.username} onClick={() => open({kind:op,user:row})}>
                      <Icon size={17}/>
                    </button>
                  })}</div></td>
                </tr>
              })}</tbody>
            </table>}
        </div>}
      {action && <dialog className="staff-modal" ref={dialog} aria-labelledby="staff-action"
        onCancel={e=>{ e.preventDefault(); close() }}>
        <form onSubmit={save} aria-busy={busy}>
          <h2 id="staff-action">{t[action.kind]}</h2>
          {user && <strong><bdi>{user.displayName}</bdi> · <bdi>{user.username}</bdi></strong>}
          {kind === 'reset' && <p>{t.resetNote}</p>}
          {kind === 'activate' && <p>{t.enableNote}</p>}
          {kind === 'deactivate' && <p>{t.disableNote}</p>}
          {(kind === 'edit' || kind === 'create') && <>
            <label>{t.name}<input name="displayName" required maxLength={100} disabled={busy} defaultValue={user?.displayName}/></label>
            <label>{t.user}<input name="username" required maxLength={100} disabled={busy} autoComplete="off" defaultValue={user?.username}/></label>
            <label>{t.role}<select name="role" disabled={busy} defaultValue={user?.role ?? 'cashier'}>
              <option value="cashier">{t.cashier}</option><option value="manager">{t.manager}</option>
            </select></label>
          </>}
          {(kind === 'create' || kind === 'reset') && <>
            {(['password','confirm'] as const).map(field =>
              <label key={field}>{t[field]}<input type="password" name={field} autoComplete="new-password"
                maxLength={1024} required disabled={busy}/></label>)}
            <p>{t.hint}</p>
          </>}
          {error && <div role="alert">{t[error]}</div>}
          <footer>
            <button type="button" disabled={busy} onClick={close}>{t.cancel}</button>
            <button type="submit" disabled={busy} className={kind==='deactivate'?'staff-danger':'staff-primary'}>
              {busy ? t.saving : kind==='edit' ? t.save : t[action.kind]}
            </button>
          </footer>
        </form>
      </dialog>}
    </section>
  )
}
