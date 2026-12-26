import { contextBridge, ipcRenderer } from 'electron'
import type { SetupBridge } from '../shared/setup'

const setup: SetupBridge = {
  getStartupState: () => ipcRenderer.invoke('aura:setup:state'),
  completeSetup: (input) => ipcRenderer.invoke('aura:setup:complete', input)
}
if (process.isMainFrame) contextBridge.exposeInMainWorld('auraSetup', setup)
