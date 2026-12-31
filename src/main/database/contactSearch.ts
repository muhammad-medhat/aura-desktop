// Shared search keys only. Stored display names and phone numbers stay unchanged.
export function nameKey(value: string): string {
  return value.normalize('NFC').replace(/[ـ\u064b-\u0652]/gu, '')
    .trim().replace(/\s+/gu, ' ').toLowerCase()
}

export function phoneFragment(text: string): string {
  const ascii = text.replace(/[٠-٩۰-۹]/g, d => String(d.charCodeAt(0) & 15))
  if (!/^\+?[0-9]+(?:[ -][0-9]+)*$/.test(ascii)) return ''
  const digits = ascii.replace(/[ -]/g, '')
  return digits.replace(/^00(?=[1-9])/, '+')
}
