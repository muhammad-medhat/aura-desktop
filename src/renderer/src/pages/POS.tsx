import { useLanguage } from '../contexts/LanguageContext'

export default function POS(): React.JSX.Element {
  const { t } = useLanguage()

  return (
    <section className="page pos-page">
      <h1>{t('pos')}</h1>
      <p>{t('underDevelopment')}</p>
    </section>
  )
}
