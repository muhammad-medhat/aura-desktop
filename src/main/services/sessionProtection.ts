import type { BrowserWindow, Input, MouseInputEvent, PowerMonitor } from 'electron'
import type { AuthService } from './authService'

type Controls = Pick<AuthService, 'activity' | 'systemLock' | 'lock' | 'onSessionChanged'>

// Listen to Electron's native input stream. No activity API is exposed to the renderer.
export function installSessionProtection(
  window: BrowserWindow,
  power: PowerMonitor,
  auth: Controls,
  revokeBackup: () => void
): () => void {
  const owner = window.webContents
  let disposed = false
  function focused(): boolean {
    return !disposed && !window.isDestroyed() && !owner.isDestroyed() &&
      window.isFocused() && owner.isFocused()
  }

  function keyboard(event: { preventDefault(): void }, input: Input): void {
    if (input.type !== 'keyDown' || !focused()) return
    if (input.control && input.shift && !input.alt && !input.meta && input.code === 'KeyL') {
      event.preventDefault()
      if (!input.isAutoRepeat) void auth.lock()
      return
    }
    if (!input.isAutoRepeat) auth.activity()
  }

  function mouse(_event: unknown, input: MouseInputEvent): void {
    if (input.type !== 'mouseDown' && input.type !== 'mouseWheel' &&
        !(input.type === 'mouseMove' && (input.movementX || input.movementY))) return
    if (focused()) auth.activity()
  }

  function protect(): void {
    // Also invalidate a pending password check and independently unlocked backup tools.
    revokeBackup()
    auth.systemLock()
  }

  const unsubscribe = auth.onSessionChanged(() => revokeBackup())
  owner.on('before-input-event', keyboard)
  owner.on('before-mouse-event', mouse)
  power.on('lock-screen', protect)
  power.on('suspend', protect)
  // Recover missed lock events. Windows unlock never authenticates an Aura account.
  power.on('resume', protect)
  power.on('unlock-screen', protect)

  function detach(): void {
    if (disposed) return
    disposed = true
    unsubscribe()
    owner.off('before-input-event', keyboard)
    owner.off('before-mouse-event', mouse)
    power.off('lock-screen', protect)
    power.off('suspend', protect)
    power.off('resume', protect)
    power.off('unlock-screen', protect)
    window.off('closed', detach)
    owner.off('destroyed', detach)
  }
  window.once('closed', detach)
  owner.once('destroyed', detach)
  return detach
}
