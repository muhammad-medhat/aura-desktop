// Applied in both processes. Compare the original strings exactly and never trim the saved password.
export function passwordIssue(current: string, next: string, username: string) {
  if (next.length > 1024 || /[\u0000\r\n\uD800-\uDFFF]/u.test(next) ||
      new TextEncoder().encode(next).length > 1024) return 'invalid'
  if (Array.from(next.trim()).length < 15) return 'short'
  if (next === current) return 'same'
  const compact = next.replace(/\s/gu, '').toLowerCase()
  if (compact === username.replace(/\s/gu, '').toLowerCase() ||
      new Set(compact).size < 4 || /^(.{1,10})\1+$/u.test(compact) ||
      ['1234567890'.repeat(103), '0123456789'.repeat(103), 'abcdefghijklmnopqrstuvwxyz',
       'qwertyuiopasdfghjklzxcvbnm'].some(sequence => sequence.startsWith(compact))) return 'weak'
  return null
}
