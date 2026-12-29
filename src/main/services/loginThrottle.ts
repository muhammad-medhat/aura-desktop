import type { AuthResult, SessionState } from '../../shared/auth'

const MAX_FAILURES = 5
const COOLDOWN_MS = 30_000
const RESET_AFTER_MS = 5 * 60_000

// Share one instance across login, screen unlock and password changes in the main process.
export function createLoginThrottle(now: () => number = () => performance.now()) {
  let failures = 0
  let resetAt = 0
  let busy = false

  function retryAfterSeconds(): number {
    const remaining = resetAt - now()
    if (remaining <= 0) {
      failures = 0
      resetAt = 0
      return 0
    }
    return failures >= MAX_FAILURES ? Math.ceil(remaining / 1000) : 0
  }

  async function run<T extends SessionState>(verify: () => Promise<AuthResult<T>>): Promise<AuthResult<T>> {
    if (busy) return { ok: false, code: 'BUSY' }

    const seconds = retryAfterSeconds()
    if (seconds > 0) {
      return { ok: false, code: 'THROTTLED', retryAfterSeconds: seconds }
    }

    busy = true
    try {
      const result = await verify()

      if (result.ok) {
        failures = 0
        resetAt = 0
      } else if (result.code === 'INVALID_CREDENTIALS') {
        failures++
        if (failures >= MAX_FAILURES) {
          resetAt = now() + COOLDOWN_MS
          return {
            ok: false,
            code: 'THROTTLED',
            retryAfterSeconds: COOLDOWN_MS / 1000
          }
        }
        resetAt = now() + RESET_AFTER_MS
      }

      return result
    } finally {
      busy = false
    }
  }

  return { run, retryAfterSeconds }
}

export type LoginThrottle = ReturnType<typeof createLoginThrottle>
