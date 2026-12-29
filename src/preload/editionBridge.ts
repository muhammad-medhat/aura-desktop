import { contextBridge, ipcRenderer } from 'electron'
import { canExposeBridge } from './canExposeBridge'
import type { EditionBridge } from '../shared/editions'

const bridge: EditionBridge = {
  getInfo: () => ipcRenderer.invoke('aura:edition:info')
}

if (canExposeBridge()) {
  contextBridge.exposeInMainWorld('auraEdition', Object.freeze(bridge))
}
