import { contextBridge, ipcRenderer } from 'electron'
import { canExposeBridge } from './canExposeBridge'
import type { BackupApi } from '../shared/backupApi'

const bridge: BackupApi = {
  unlock: (username,password) => ipcRenderer.invoke('aura:backup:unlock',username,password),
  lock: () => ipcRenderer.invoke('aura:backup:lock'),
  listBackups: () => ipcRenderer.invoke('aura:backup:list'),
  getHistory: (filter = {}) => ipcRenderer.invoke('aura:backup:history',filter),
  createManualBackup: () => ipcRenderer.invoke('aura:backup:create'),
  previewRestore: id => ipcRenderer.invoke('aura:backup:preview',id),
  restoreBackup: request => ipcRenderer.invoke('aura:backup:restore',request),
  getSchedule: () => ipcRenderer.invoke('aura:backup:schedule'),
  setSchedule: value => ipcRenderer.invoke('aura:backup:configure',value),
  previewRetention: () => ipcRenderer.invoke('aura:backup:retention')
}

if (canExposeBridge()) {
  contextBridge.exposeInMainWorld('auraBackup', Object.freeze(bridge))
}
