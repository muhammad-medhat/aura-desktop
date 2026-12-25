import { useLanguage } from '../contexts/LanguageContext'

export default function Reports(): React.JSX.Element {
  const { t } = useLanguage()

  return (
    <section className="page reports-page">
      <h1>{t('reports')}</h1>
      <p>{t('underDevelopment')}</p>
    </section>
  )
}
