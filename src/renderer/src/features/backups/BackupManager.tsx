import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import type { BackupMetadata, RestorePreview } from '../../../../shared/backup'
import { useLanguage } from '../../contexts/LanguageContext'
import './backupManager.css'

export default function BackupManager(): React.JSX.Element {
  const { language } = useLanguage()
  const ar = language === 'ar'
  const label = (arabic: string, english: string): string => ar ? arabic : english
  const api = window.auraBackup
  const [expires, setExpires] = useState(0)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [items, setItems] = useState<readonly BackupMetadata[]>([])
  const [selected, setSelected] = useState<RestorePreview | null>(null)

  function reset(): void {
    setExpires(0)
    setSelected(null)
    setItems([])
  }

  useEffect(() => () => { void api?.lock().catch(() => undefined) }, [api])
  useEffect(() => {
    if (!expires) return
    const token = window.setTimeout(() => {
      setExpires(0)
      setItems([])
      setSelected(null)
      setMessage('')
      void api.lock().catch(() => undefined)
    }, Math.max(0, expires - Date.now()))
    return () => window.clearTimeout(token)
  }, [api,expires])

  function problem(code: string): void {
    if (code === 'FORBIDDEN') {
      reset()
      setMessage(label('تعذّر التحقق من صلاحية المدير. حاول مرة أخرى.','Administrator access denied or expired. Try again.'))
    } else if (code === 'CANCELLED') {
      setMessage(label('أُلغيت الاستعادة.','Restore cancelled.'))
    } else {
      setMessage(label('تعذّر إتمام العملية. ','Operation failed. ') + code)
    }
  }

  async function run(task: () => Promise<void>): Promise<void> {
    if (busy) return
    setBusy(true)
    setMessage('')
    try { await task() }
    catch { reset(); setMessage(label('تعذّر الاتصال بالتطبيق.','Unable to contact Aura POS.')) }
    finally { setBusy(false) }
  }

  async function refresh(): Promise<void> {
    setSelected(null)
    const result = await api.listBackups()
    if (result.ok) setItems(result.data)
    else problem(result.code)
  }

  function unlock(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault()
    if (busy) return
    const form = event.currentTarget
    const data = new FormData(form)
    form.reset()
    void run(async () => {
      const result = await api.unlock(String(data.get('username')),String(data.get('password')))
      data.delete('password')
      if (!result.ok) return problem(result.code)
      setExpires(result.data.expiresAt)
      await refresh()
    })
  }

  async function create(): Promise<void> {
    const result = await api.createManualBackup()
    if (!result.ok) return problem(result.code)
    setMessage(label('تم إنشاء نسخة احتياطية والتحقق منها.','Backup created and verified.'))
    await refresh()
  }

  async function preview(id: string): Promise<void> {
    setSelected(null)
    const result = await api.previewRestore(id)
    if (!result.ok) return problem(result.code)
    setSelected(result.data)
  }

  async function restore(): Promise<void> {
    if (!selected) return
    setSelected(null)
    const result = await api.restoreBackup({backupId:selected.backup.id,confirmed:true})
    if (!result.ok) return problem(result.code)
    reset()
    setMessage(label('تمت الاستعادة. أعد فتح البرنامج.','Restore complete. Reopen Aura POS.'))
  }

  const names = ar ? { manual:'يدوية',automatic:'تلقائية',safety:'أمان',upgrade:'قبل الترقية' }
    : { manual:'Manual',automatic:'Automatic',safety:'Safety',upgrade:'Pre-upgrade' }
  const stamp = (item: BackupMetadata): string =>
    new Date(item.createdAt).toLocaleString(ar ? 'ar-EG' : 'en-GB')

  return (
    <section className="aura-bm" aria-busy={busy}>
      <h2>{label('النسخ الاحتياطية','Backups')}</h2>
      {!api ? <p>{label('خدمة النسخ الاحتياطي غير متاحة.','Backup service unavailable.')}</p> :
        !expires ? (
          <form onSubmit={unlock} autoComplete="off">
            <p>{label('أدخل بيانات المدير للوصول لمدة خمس دقائق.','Enter administrator credentials for five minutes of access.')}</p>
            <label>{label('اسم المستخدم','Username')}
              <input name="username" required maxLength={100} disabled={busy} autoComplete="off" />
            </label>
            <label>{label('كلمة المرور','Password')}
              <input name="password" type="password" required maxLength={1024} disabled={busy} autoComplete="off" />
            </label>
            <button type="submit" disabled={busy}>{label('فتح إدارة النسخ','Unlock backups')}</button>
          </form>
        ) : (
          <>
            <div className="aura-bm-actions">
              <button type="button" disabled={busy} onClick={() => void run(create)}>{label('إنشاء نسخة','Create backup')}</button>
              <button type="button" disabled={busy} onClick={() => void run(refresh)}>{label('تحديث','Refresh')}</button>
              <button type="button" disabled={busy} onClick={() => {
                reset()
                setMessage('')
                void api.lock().catch(() => undefined)
              }}>{label('قفل','Lock')}</button>
            </div>
            {selected && <div className="aura-bm-warning">
              <strong>{label('تم التحقق من النسخة','Verified backup')} · {stamp(selected.backup)}</strong>
              <p><bdi>{selected.backup.id}</bdi></p>
              <p>{label('ستحل هذه النسخة محل جميع البيانات والحسابات. سيتم حفظ نسخة أمان وإغلاق البرنامج. أكّد خلال دقيقة واحدة.',
                'This replaces all records and accounts. Aura POS will create a safety backup and close. Confirm within one minute.')}</p>
              <button type="button" disabled={busy} onClick={() => setSelected(null)}>{label('إلغاء','Cancel')}</button>
              <button type="button" disabled={busy} onClick={() => void run(restore)}>{label('متابعة الاستعادة','Continue to restore')}</button>
            </div>}
            {!items.length && <p>{label('لا توجد نسخ مكتملة.','No complete backups.')}</p>}
            <ul>{items.map(item => (
              <li key={item.id}>
                <span>{names[item.kind]} · {stamp(item)} · {Math.ceil(item.sizeBytes/1024)} KiB</span>
                <button type="button" disabled={busy} onClick={() => void run(() => preview(item.id))}>
                  {label('تحقق ومعاينة','Verify and preview')}
                </button>
              </li>
            ))}</ul>
          </>
        )}
      <div role="status">{busy ? label('جارٍ التنفيذ…','Working…') : message}</div>
    </section>
  )
}
