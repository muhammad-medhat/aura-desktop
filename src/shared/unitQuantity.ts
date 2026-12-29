import type { DecimalPlaces } from './catalog'

export function isUnitPrecision(value: unknown): value is DecimalPlaces {
  return value === 0 || value === 1 || value === 2 || value === 3
}

// Parse unsigned user input. The operation decides whether zero is allowed.
// Build the scaled integer as text so rounding cannot silently alter inventory.
export function parseUnitQuantity(input: string, places: DecimalPlaces): number | null {
  if (!isUnitPrecision(places) || typeof input !== 'string' || input.length > 64) return null
  const text = input.trim()
    .replace(/[٠-٩۰-۹]/g, digit => String(digit.charCodeAt(0) & 15))
    .replace(/٫/g, '.')
  if (!/^[0-9]+(?:\.[0-9]+)?$/.test(text)) return null
  const [whole, fraction = ''] = text.split('.')
  if (fraction.length > places) return null
  const scaled = Number(whole + fraction.padEnd(places, '0'))
  return Number.isSafeInteger(scaled) ? scaled : null
}

// Stable decimal representation for forms and signed ledger changes.
export function formatUnitQuantity(scaled: number, places: DecimalPlaces): string {
  if (!Number.isSafeInteger(scaled) || !isUnitPrecision(places)) {
    throw new RangeError('Invalid scaled quantity or unit precision')
  }
  if (places === 0) return String(scaled)
  const digits = String(Math.abs(scaled)).padStart(places + 1, '0')
  const sign = scaled < 0 ? '-' : ''
  return sign + digits.slice(0, -places) + '.' + digits.slice(-places)
}
