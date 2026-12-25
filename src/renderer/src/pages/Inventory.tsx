import { useLanguage } from '../contexts/LanguageContext'

export default function Inventory(): React.JSX.Element {
  const { t } = useLanguage()

  return (
    <section className="page inventory-page">
      <h1>{t('inventory')}</h1>
      <p>{t('underDevelopment')}</p>
    </section>
  )
}
