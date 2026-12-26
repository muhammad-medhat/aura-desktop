import { useEdition } from '../contexts/EditionContext'

export default function EditionBadge(): React.JSX.Element {
  const { edition } = useEdition()
  return (
    <span dir="ltr" style={{
      fontSize: '0.8rem', fontWeight: 600, lineHeight: 1.5,
      border: '1px solid currentColor', borderRadius: '0.5rem', padding: '2px 8px'
    }}>
      {edition === 'pro' ? 'Pro' : 'Standard'}
    </span>
  )
}
