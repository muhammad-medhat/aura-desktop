import type { DatabaseSync } from 'node:sqlite'

import { normalizePhone as normalizeSupplierPhone } from './phone.ts'
export { normalizeSupplierPhone }

// Never include supplier contact details in diagnostics.
export function inspectSupplierPhones(db: DatabaseSync) {
  const invalidIds: number[] = []
  const owners = new Map<string, number[]>()
  for (const row of db.prepare(`SELECT id, phone, instr(phone,char(0)) AS nul
      FROM suppliers WHERE phone IS NOT NULL ORDER BY id`).iterate()) {
    const key = normalizeSupplierPhone(row.phone)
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
