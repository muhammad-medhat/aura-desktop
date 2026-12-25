import { useLanguage } from '../contexts/LanguageContext'

export default function Settings(): React.JSX.Element {
  const { t } = useLanguage()

  return (
    <section className="page settings-page">
      <h1>{t('settings')}</h1>
      <p>{t('underDevelopment')}</p>
    </section>
  )
}
