import { createContext, useContext, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import type { EditionBridge, EditionInfo, Feature } from '../../../shared/editions'

declare global {
  interface Window {
    readonly auraEdition: EditionBridge
  }
}

const Context = createContext<EditionInfo | null>(null)

export function EditionProvider({ children }: { children: ReactNode }): React.JSX.Element {
  const [info, setInfo] = useState<EditionInfo | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let active = true
    async function load(): Promise<void> {
      try {
        const result = await window.auraEdition.getInfo()
        if (!result?.features || !['standard', 'pro'].includes(result.edition)) {
          throw new Error('Invalid edition response')
        }
        if (active) setInfo(result)
      } catch (error) {
        console.error(error)
        if (active) setFailed(true)
      }
    }
    void load()
    return () => { active = false }
  }, [])
  if (failed) {
    return (
      <div role="alert">
        <p lang="ar" dir="rtl">تعذر تحميل إصدار البرنامج</p>
        <p lang="en">Could not load the app edition.</p>
        <button type="button" onClick={() => window.location.reload()}>إعادة المحاولة / Retry</button>
      </div>
    )
  }
  if (!info) return <div role="status">جارٍ التحميل / Loading…</div>
  return <Context.Provider value={info}>{children}</Context.Provider>
}

export function useEdition() {
  const info = useContext(Context)
  if (!info) throw new Error('useEdition requires EditionProvider')
  return { edition: info.edition, can: (key: Feature) => info.features[key] === true }
}

interface GateProps {
  feature: Feature
  children: ReactNode
  fallback?: ReactNode
}

export function FeatureGate({ feature, children, fallback = null }: GateProps): React.JSX.Element {
  const { can } = useEdition()
  return <>{can(feature) ? children : fallback}</>
}
