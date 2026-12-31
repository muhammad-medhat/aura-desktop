// null is an absent phone. undefined is invalid and must never be stored.
export function normalizePhone(raw: unknown): string | null | undefined {
  if (raw === null) return null
  if (typeof raw !== 'string' || raw.length > 40 || /[^0-9٠-٩۰-۹ +\-]/u.test(raw)) return undefined
  const text = raw.trim().replace(/[٠-٩۰-۹]/g, digit => String(digit.charCodeAt(0) & 15))
  if (!text) return null
  if (!/^\+?[0-9]+(?:[ -][0-9]+)*$/.test(text)) return undefined
  const key = text.replace(/[ -]/g, '').replace(/^00/, '+')
  return /^(?:\+[1-9][0-9]{6,14}|[0-9]{7,15})$/.test(key) ? key : undefined
}

