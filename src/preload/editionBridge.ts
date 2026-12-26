import { contextBridge, ipcRenderer } from 'electron'
import type { EditionBridge } from '../shared/editions'

const bridge: EditionBridge = {
  getInfo: () => ipcRenderer.invoke('aura:edition:info')
}

contextBridge.exposeInMainWorld('auraEdition', bridge)
