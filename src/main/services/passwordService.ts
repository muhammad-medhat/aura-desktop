import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'

// Version 1 is fixed. Never accept arbitrary scrypt costs from a database row.
// Keep this profile available for verification if a new version is introduced.
const profile = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 } as const
const prefix = 'scrypt$v1$32768$8$3$'
const saltBytes = 16
const keyBytes = 32
const encodedLength = prefix.length + saltBytes * 2 + 1 + keyBytes * 2

// Enrollment rules such as minimum length belong in the setup service.
// Preserve spaces and Unicode exactly. Reject malformed UTF-16 before UTF-8 conversion.
function validInput(password: unknown): password is string {
  return typeof password === 'string' && password.length > 0 &&
    password.length <= 1024 && !/[\uD800-\uDFFF]/u.test(password) &&
    Buffer.byteLength(password, 'utf8') <= 1024
}

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, keyBytes, profile, (error, key) => {
      if (error) reject(error)
      else resolve(key)
    })
  })
}

// Store the complete returned string in users.password_hash.
export async function hashPassword(password: string): Promise<string> {
  if (!validInput(password)) throw new Error('INVALID_PASSWORD_INPUT')
  const salt = randomBytes(saltBytes)
  const key = await derive(password, salt)
  try {
    return prefix + salt.toString('hex') + '$' + key.toString('hex')
  } finally {
    key.fill(0)
  }
}

// Invalid credentials and unsupported records return false.
// Operational errors propagate so the caller can handle them separately.
export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  if (!validInput(password) || typeof storedHash !== 'string' ||
      storedHash.length !== encodedLength || !storedHash.startsWith(prefix)) {
    return false
  }

  const parts = /^([0-9a-f]{32})\$([0-9a-f]{64})$/.exec(storedHash.slice(prefix.length))
  if (!parts) return false

  const salt = Buffer.from(parts[1]!, 'hex')
  const expected = Buffer.from(parts[2]!, 'hex')
  const actual = await derive(password, salt)
  try {
    return timingSafeEqual(actual, expected)
  } finally {
    actual.fill(0)
    expected.fill(0)
  }
}
