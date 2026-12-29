import type { AuthBridge } from '../../shared/auth'

declare global {
  interface Window {
    readonly auraAuth: AuthBridge
  }
}
