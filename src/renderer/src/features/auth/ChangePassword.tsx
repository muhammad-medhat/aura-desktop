import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { Eye, EyeOff, KeyRound } from 'lucide-react'
import { passwordIssue } from '../../../../shared/passwordChange'
import { useAuth } from '../../contexts/AuthContext'
import { useLanguage } from '../../contexts/LanguageContext'
import './changePassword.css'

const strings = {
  en: {
    required: 'Set your personal password', temporary: 'Temporary password',
    logout: 'Sign out', guidance: 'Replace the temporary password from your administrator before using Aura POS.',
    language: 'العربية',
    title: 'Change password', current: 'Current password', next: 'New password',
    confirm: 'Confirm new password', cancel: 'Cancel', saving: 'Saving…',
    save: 'Save and sign out', show: 'Show', hide: 'Hide',
    note: 'You’ll sign in again with your new password.',
    short: 'Use at least 15 characters, excluding leading and trailing spaces.',
    invalid: 'Use valid text up to 1,024 UTF-8 bytes.',
    same: 'Choose a password different from your current one.',
    weak: 'Try a longer phrase. Avoid your username, repeated patterns and simple sequences.',
    mismatch: 'The passwords don’t match.', missing: 'Complete all three fields.',
    wrong: 'Your current password is incorrect.', failed: 'Could not change the password. Try again.',
    wait: (seconds: number) => `Too many attempts. Try again in ${seconds}s.`
  },
  ar: {
    required: 'أنشئ كلمة مرورك الشخصية', temporary: 'كلمة المرور المؤقتة',
    logout: 'تسجيل الخروج', guidance: 'غيّر كلمة المرور المؤقتة التي استلمتها من المسؤول قبل استخدام البرنامج.',
    language: 'English',
    title: 'تغيير كلمة المرور', current: 'كلمة المرور الحالية', next: 'كلمة المرور الجديدة',
    confirm: 'تأكيد كلمة المرور الجديدة', cancel: 'إلغاء', saving: 'جارٍ الحفظ…',
    save: 'حفظ وتسجيل الخروج', show: 'إظهار', hide: 'إخفاء',
    note: 'ستحتاج إلى تسجيل الدخول مجددًا بكلمة المرور الجديدة.',
    short: 'استخدم ١٥ حرفًا على الأقل دون احتساب المسافات في البداية والنهاية.',
    invalid: 'استخدم نصًا صالحًا لا يتجاوز ١٠٢٤ بايت بترميز UTF-8.',
    same: 'اختر كلمة مرور مختلفة عن كلمة المرور الحالية.',
    weak: 'استخدم عبارة أطول وتجنّب اسم المستخدم والأنماط المتكررة والتسلسلات البسيطة.',
    mismatch: 'كلمتا المرور غير متطابقتين.', missing: 'أكمل الحقول الثلاثة.',
    wrong: 'كلمة المرور الحالية غير صحيحة.', failed: 'تعذّر تغيير كلمة المرور. حاول مجددًا.',
    wait: (seconds: number) => `محاولات كثيرة. حاول مجددًا بعد ${seconds} ثانية.`
  }
}
const fields = ['current', 'next', 'confirm'] as const
type Issue = Exclude<ReturnType<typeof passwordIssue>, null> | 'mismatch' | 'missing' | 'wrong' | 'failed'

export default function ChangePassword({ required = false }: { required?: boolean }): React.JSX.Element {
  const { language, toggleLanguage } = useLanguage()
  const text = strings[language]
  const auth = useAuth()
  const dialog = useRef<HTMLDialogElement>(null)
  const form = useRef<HTMLFormElement>(null)
  const [shown, setShown] = useState('')
  const [issue, setIssue] = useState<Issue | null>(null)
  const [until, setUntil] = useState(0)
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    if (required) form.current?.querySelector('input')?.focus()
  }, [required])

  const busy = auth.pending === 'changePassword'

  useEffect(() => {
    if (!until) return
    function tick(): void {
      const left = Math.max(0, Math.ceil((until - performance.now()) / 1000))
      setSeconds(left)
      if (!left) setUntil(0)
    }
    tick()
    const timer = window.setInterval(tick, 250)
    return () => window.clearInterval(timer)
  }, [until])

  useEffect(() => {
    function clear(): void {
      form.current?.reset()
      setShown('')
      setIssue(null)
    }
    window.addEventListener('blur', clear)
    return () => window.removeEventListener('blur', clear)
  }, [])

  function values(): string[] {
    return Array.from(form.current!.querySelectorAll('input'), input => input.value)
  }

  function validate(submit: boolean): Issue | null {
    const [current, next, confirm] = values()
    if (submit && (!current || !next || !confirm)) return 'missing'
    const problem = next ? passwordIssue(current, next, auth.user?.username ?? '') : null
    return problem ?? (confirm && confirm !== next ? 'mismatch' : null)
  }

  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    if (auth.isBusy || until) return
    const problem = validate(true)
    if (problem) return setIssue(problem)
    const [currentPassword, newPassword] = values()
    form.current?.reset()
    setShown('')
    setIssue(null)
    const result = await auth.changePassword({ currentPassword, newPassword })
    if (result.ok || !dialog.current?.open) return
    if (result.code === 'THROTTLED') setUntil(performance.now() + result.retryAfterSeconds * 1000)
    else setIssue(result.code === 'INVALID_CREDENTIALS' ? 'wrong' : 'failed')
    requestAnimationFrame(() => form.current?.querySelector('input')?.focus())
  }

  return (
    <>
      {!required && <button type="button" className="theme-switcher" disabled={auth.isBusy}
        title={text.title} aria-label={text.title} aria-haspopup="dialog"
        onClick={() => {
          dialog.current?.showModal()
          form.current?.querySelector('input')?.focus()
        }}>
        <KeyRound size={20} aria-hidden="true" />
      </button>}
      <dialog open={required || undefined} className="password-dialog" ref={dialog} aria-labelledby="password-title"
        onCancel={event => { if (required || busy) event.preventDefault() }}
        onClose={() => { form.current?.reset(); setShown(''); setIssue(null); auth.clearError() }}>
        <form ref={form} onSubmit={save} noValidate aria-busy={busy}>
          {required && <div className="required-brand">
            <strong dir="ltr">Aura POS</strong>
            <button type="button" onClick={toggleLanguage}>{text.language}</button>
          </div>}
          <h2 id="password-title"><KeyRound size={22} aria-hidden="true" />{required ? text.required : text.title}</h2>
          {required ? <p><bdi>{auth.user?.username}</bdi> · {text.guidance}</p> :
            <><bdi>{auth.user?.username}</bdi><p>{text.note}</p></>}
          {fields.map(field => (
            <div key={field}>
              <label htmlFor={'pw-' + field}>{required && field === 'current' ? text.temporary : text[field]}</label>
              <div className="password-entry">
                <input id={'pw-' + field} required type={shown === field ? 'text' : 'password'}
                  disabled={busy} autoComplete="off" maxLength={1024} spellCheck={false}
                  onChange={() => setIssue(validate(false))} aria-describedby="password-info" />
                <button type="button" disabled={busy}
                  aria-label={(shown === field ? text.hide : text.show) + ' ' + text[field]}
                  onClick={() => setShown(shown === field ? '' : field)}>
                  {shown === field ? <EyeOff size={18} /> : <Eye size={18} />}
                </button>
              </div>
            </div>
          ))}
          <p id="password-info" role="status" className={issue || seconds ? 'pw-error' : ''}>
            {seconds ? text.wait(seconds) : issue ? text[issue] : text.short}
          </p>
          <footer>
            <button type="button" disabled={busy} onClick={() => {
              if (required) void auth.logout()
              else dialog.current?.close()
            }}>{required ? text.logout : text.cancel}</button>
            <button type="submit" disabled={busy || !!until}>{busy ? text.saving : text.save}</button>
          </footer>
        </form>
      </dialog>
    </>
  )
}
