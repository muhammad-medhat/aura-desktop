import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { ArrowLeft, ArrowRight, CircleAlert, Eye, EyeOff, Globe2, LoaderCircle, LockKeyhole,
  Moon, Store, Sun, UserRound } from 'lucide-react'
import { useAuth } from '../../contexts/AuthContext'
import { useLanguage } from '../../contexts/LanguageContext'
import { useTheme } from '../../contexts/ThemeContext'
import { loginText } from './loginText'
import artwork from './shop.svg'
import './login.css'

// Optional, local build-time branding. No arbitrary paths or remote images.
const logo = Object.values(import.meta.glob<string>('../../assets/store-logo.png', {
  eager: true, import: 'default', query: '?url'
}))[0]
const key = 'aura.rememberedUsername'
function remembered(): string {
  try { return localStorage.getItem(key)?.slice(0, 100) ?? '' } catch { return '' }
}
function saveName(name: string): void {
  try {
    if (name) localStorage.setItem(key, name)
    else localStorage.removeItem(key)
  } catch { /* Local preferences may be unavailable. */ }
}

export default function LoginPage({ nameAr, nameEn }: {
  nameAr?: string
  nameEn?: string
}): React.JSX.Element {
  const auth = useAuth()
  const { language, isRTL, toggleLanguage, t } = useLanguage()
  const { isDark, toggleTheme } = useTheme()
  const text = loginText[language]
  const shop = (isRTL ? nameAr || nameEn : nameEn || nameAr) || 'Aura POS'
  const locked = auth.session?.status === 'locked' ? auth.session : null
  const [username, setUsername] = useState(remembered)
  const [remember, setRemember] = useState(Boolean(username))
  const [visible, setVisible] = useState(false)
  const [caps, setCaps] = useState(false)
  const [missing, setMissing] = useState<'missingName' | 'missingPassword' | null>(null)
  const [seconds, setSeconds] = useState(0)
  const userRef = useRef<HTMLInputElement>(null)
  const passRef = useRef<HTMLInputElement>(null)
  const submitting = useRef(false)
  const pending = auth.isBusy || auth.isLoading
  const blocked = pending || seconds > 0
  const Arrow = isRTL ? ArrowLeft : ArrowRight
  const busyError = auth.status === 'error'
  const switchLabel = isDark ? t('switchToLight') : t('switchToDark')

  // A system lock can occur while the login or unlock form is already visible.
  useEffect(() => {
    function clearPassword(): void {
      if (passRef.current) passRef.current.value = ''
      setVisible(false)
      setCaps(false)
    }
    function visibility(): void {
      if (document.hidden) clearPassword()
    }
    window.addEventListener('blur', clearPassword)
    document.addEventListener('visibilitychange', visibility)
    return () => {
      window.removeEventListener('blur', clearPassword)
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [])

  useEffect(() => {
    if (auth.status !== 'signedOut' && auth.status !== 'locked') return
    setVisible(false)
    setMissing(null)
    if (passRef.current) passRef.current.value = ''
    const field = auth.status === 'locked' || userRef.current?.value ? passRef : userRef
    field.current?.focus()
  }, [auth.status])

  useEffect(() => {
    if (auth.error?.code !== 'THROTTLED') return
    const deadline = performance.now() + auth.error.retryAfterSeconds * 1000
    function tick(): void {
      const remaining = Math.max(0, Math.ceil((deadline - performance.now()) / 1000))
      setSeconds(remaining)
      if (!remaining) {
        clearInterval(timer)
        auth.clearError()
      }
    }
    const timer = setInterval(tick, 200)
    tick()
    return () => { clearInterval(timer); setSeconds(0) }
  }, [auth.error, auth.clearError])

  function edit(): void {
    setMissing(null)
    if (auth.error && auth.error.code !== 'THROTTLED') auth.clearError()
  }

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    if (blocked || submitting.current) return
    const password = passRef.current?.value ?? ''
    if (!locked && !username.trim()) {
      setMissing('missingName')
      userRef.current?.focus()
      return
    }
    if (!password) {
      setMissing('missingPassword')
      passRef.current?.focus()
      return
    }
    submitting.current = true
    setVisible(false)
    setMissing(null)
    if (passRef.current) passRef.current.value = ''
    try {
      const result = locked ? await auth.unlock(password) :
        await auth.login({ username: username.trim(), password })
      if (result.ok && !locked) saveName(remember ? result.state.user.username : '')
      if (!result.ok) requestAnimationFrame(() => passRef.current?.focus())
    } finally {
      submitting.current = false
    }
  }

  const message = seconds ? text.wait(seconds) : missing ? text[missing] :
    auth.error ? text[auth.error.code] : ''
  return (
    <main className="aura-login" lang={language} dir={isRTL ? 'rtl' : 'ltr'}>
      <section className="al-pane" aria-labelledby="login-title">
        <div className="al-tools">
          <button type="button" onClick={toggleLanguage}>
            <Globe2 size={17} aria-hidden="true" />
            <span lang={isRTL ? 'en' : 'ar'}>{isRTL ? 'English' : 'العربية'}</span>
          </button>
          <button type="button" onClick={toggleTheme} aria-label={switchLabel} title={switchLabel}>
            {isDark ? <Sun size={18} /> : <Moon size={18} />}
          </button>
        </div>
        <div className="al-body">
          <div className="al-shop">
            {logo ? <img src={logo} alt="" /> : <span><Store size={23} /></span>}
            <bdi>{shop}</bdi>
          </div>
          <h1 id="login-title">{locked ? text.locked : text.title}</h1>
          <p className="al-sub">{locked ? text.resume[locked.reason] : text.subtitle}</p>
          {auth.passwordChanged && !locked && (
            <p className="al-sub" role="status">
              {isRTL ? 'تم تغيير كلمة المرور. سجّل الدخول بكلمة المرور الجديدة.' :
                'Password changed. Sign in with your new password.'}
            </p>
          )}
          {busyError ? <div>
            <p role="alert" className="al-note">{message}</p>
            <button type="button" className="al-primary" onClick={() => void auth.refresh()}>{text.retry}</button>
          </div> : (
            <form onSubmit={submit} noValidate aria-busy={pending}>
              <label htmlFor="login-user">{text.name}</label>
              <div className="al-field">
                <UserRound size={19} aria-hidden="true" />
                <input id="login-user" ref={userRef} autoComplete="username" maxLength={100}
                  placeholder={text.nameHint} value={locked?.username ?? username}
                  readOnly={Boolean(locked)} disabled={pending} aria-invalid={missing === 'missingName'}
                  onChange={e => { setUsername(e.currentTarget.value); edit() }} />
              </div>
              <label htmlFor="login-password">{text.password}</label>
              <div className="al-field">
                <LockKeyhole size={19} aria-hidden="true" />
                <input key={locked ? "unlock" : "login"} id="login-password" ref={passRef} type={visible ? 'text' : 'password'}
                  autoComplete="off" spellCheck={false} placeholder={text.passwordHint}
                  disabled={pending} aria-invalid={missing === 'missingPassword'}
                  onChange={edit} onKeyUp={e => setCaps(e.getModifierState('CapsLock'))}
                  onBlur={() => setCaps(false)} />
                <button type="button" aria-label={visible ? text.hide : text.show}
                  aria-pressed={visible} onClick={() => setVisible(v => !v)}>
                  {visible ? <EyeOff size={19} /> : <Eye size={19} />}
                </button>
              </div>
              {caps && <small role="status">{text.caps}</small>}
              {!locked && <label className="al-remember">
                <input type="checkbox" checked={remember} disabled={pending} onChange={e => {
                  setRemember(e.target.checked)
                  if (!e.target.checked) saveName('')
                }} />
                {text.remember}
              </label>}
              {message && <p role={seconds ? 'status' : 'alert'} className="al-note">
                <CircleAlert size={17} />{message}
              </p>}
              <button className="al-primary" type="submit" disabled={blocked}>
                {pending ? <><LoaderCircle size={20} className="al-spin" />{text.busy}</> :
                  <>{locked ? text.unlock : text.signIn}<Arrow size={20} /></>}
              </button>
              {locked && <button className="al-change" type="button" disabled={pending}
                onClick={() => void auth.logout()}>{text.change}</button>}
            </form>
          )}
        </div>
      </section>
      <aside className="al-art">
        <div className="al-brand" dir="ltr">
          <svg width="36" height="36" viewBox="0 0 36 36" aria-hidden="true">
            <path fill="#86f5cf" d="M1 30 14 5Q18-1 22 5L35 30H25L18 15 11 30Z"/>
            <circle fill="#ffd18b" cx="18" cy="28" r="4"/>
          </svg>Aura POS
        </div>
        <div className="al-poster">
          <img src={artwork} alt="" />
          <h2>{text.headline}</h2><p>{text.description}</p>
        </div>
      </aside>
    </main>
  )
}
