// The sandbox supplies a restricted process object. Never publish a bridge
// without an explicit sandbox and an isolated context.
export function canExposeBridge(): boolean {
  if (process.sandboxed !== true || process.contextIsolated !== true) return false
  if (typeof process.isMainFrame === 'boolean') return process.isMainFrame
  const frame = (globalThis as { window?: { top?: unknown } }).window
  return !!frame && frame.top === frame
}
