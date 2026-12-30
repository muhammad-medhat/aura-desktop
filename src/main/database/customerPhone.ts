import type { DatabaseSync } from 'node:sqlite'

// null is an absent phone. undefined is invalid and must never be stored.
export function normalizeCustomerPhone(raw: unknown): string | null | undefined {
  if (raw === null) return null
  if (typeof raw !== 'string' || raw.length > 40 || /[^0-9٠-٩۰-۹ +\-]/u.test(raw)) return undefined
  const text = raw.trim().replace(/[٠-٩۰-۹]/g, digit => String(digit.charCodeAt(0) & 15))
  if (!text) return null
  if (!/^\+?[0-9]+(?:[ -][0-9]+)*$/.test(text)) return undefined
  const key = text.replace(/[ -]/g, '').replace(/^00/, '+')
  return /^(?:\+[1-9][0-9]{6,14}|[0-9]{7,15})$/.test(key) ? key : undefined
}

// Never include customer contact details in diagnostics.
export function inspectCustomerPhones(db: DatabaseSync) {
  const invalidIds: number[] = []
  const owners = new Map<string, number[]>()
  for (const row of db.prepare(`SELECT id, phone, instr(phone,char(0)) AS nul
      FROM customers WHERE phone IS NOT NULL ORDER BY id`).iterate()) {
    const key = normalizeCustomerPhone(row.phone)
    const id = Number(row.id)
    if (key === undefined || row.nul) invalidIds.push(id)
    else if (key !== null) {
      const ids = owners.get(key) ?? []
      ids.push(id)
      owners.set(key, ids)
    }
  }
  const duplicateIds = [...owners.values()].filter(ids => ids.length > 1)
  return { invalidIds, duplicateIds }
}
