import { useLanguage } from '../contexts/LanguageContext'

export default function Invoices(): React.JSX.Element {
  const { t } = useLanguage()

  return (
    <section className="page invoices-page">
      <h1>{t('invoices')}</h1>
      <p>{t('underDevelopment')}</p>
    </section>
  )
}
