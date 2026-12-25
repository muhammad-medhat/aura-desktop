import { useLanguage } from '../contexts/LanguageContext'

export default function Dashboard(): React.JSX.Element {
  const { t } = useLanguage()

  return (
    <section className="page dashboard-page">
      <h1>{t('dashboard')}</h1>
      <p>{t('welcome')}</p>
    </section>
  )
}
