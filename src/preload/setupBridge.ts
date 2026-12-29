import { contextBridge, ipcRenderer } from 'electron'
import { canExposeBridge } from './canExposeBridge'
import type { SetupBridge } from '../shared/setup'

const setup: SetupBridge = {
  getStartupState: () => ipcRenderer.invoke('aura:setup:state'),
  completeSetup: (input) => ipcRenderer.invoke('aura:setup:complete', input)
}

if (canExposeBridge()) {
  contextBridge.exposeInMainWorld('auraSetup', Object.freeze(setup))
}
