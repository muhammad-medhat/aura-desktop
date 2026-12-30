// Executable design examples only. No application imports this module.
export function digits(text) {
  return text.replace(/[٠-٩۰-۹]/g, d => String(d.charCodeAt(0) & 15))
}
export function phoneKey(raw) {
  if (raw === null) return null
  if (typeof raw !== 'string' || raw.length > 40 || /[^0-9٠-٩۰-۹ +\-]/u.test(raw)) {
    throw Error('INVALID_PHONE')
  }
  if (!raw.trim()) return null
  const text = digits(raw.trim())
  if (!/^\+?[0-9]+(?:[ -][0-9]+)*$/.test(text)) throw Error('INVALID_PHONE')
  const key = text.replace(/[ -]/g, '').replace(/^00/, '+')
  if (!/^(?:\+[1-9][0-9]{6,14}|[0-9]{7,15})$/.test(key) || /^0+$/.test(key)) {
    throw Error('INVALID_PHONE')
  }
  return key
}

export function nameKey(text) {
  return text.normalize('NFC').replace(/[ـ\u064b-\u0652]/gu, '')
    .trim().replace(/\s+/gu, ' ').toLowerCase()
}

// For customer records already stored in canonical form.
export const summary = `
  SELECT c.id AS customerId,
    coalesce(sum(max(b.balance_minor,0)),0) AS owedMinor,
    coalesce(sum(max(-b.balance_minor,0)),0) AS refundDueMinor,
    coalesce(sum(b.balance_minor),0) AS balanceMinor
  FROM customers c LEFT JOIN sale_balances b ON b.customer_id=c.id
  WHERE c.id=? GROUP BY c.id`
export const history = `
  SELECT s.id, s.invoice_no AS invoiceNo, s.customer_id AS customerId,
    s.customer_name AS customerName, s.created_at AS createdAt,
    b.net_minor AS netMinor, b.paid_minor AS paidMinor, b.balance_minor AS balanceMinor
  FROM sales s JOIN sale_balances b ON b.sale_id=s.id
  WHERE s.customer_id=? AND (? IS NULL OR s.id < ?)
  ORDER BY s.id DESC LIMIT ?`
export const deactivate = `
  UPDATE customers SET is_active=0 WHERE id=? AND is_active=1 AND NOT EXISTS (
    SELECT 1 FROM sale_balances WHERE customer_id=customers.id AND balance_minor<>0
  )`
