import { useLanguage } from '../contexts/LanguageContext'

export default function Products(): React.JSX.Element {
  const { t } = useLanguage()

  return (
    <section className="page products-page">
      <h1>{t('products')}</h1>
      <p>{t('underDevelopment')}</p>
    </section>
  )
}
