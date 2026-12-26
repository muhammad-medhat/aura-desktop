import type { SetupBridge } from '../../shared/setup'
declare global {
  interface Window {
    readonly auraSetup: SetupBridge
  }
}
