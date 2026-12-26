import { app, ipcMain } from 'electron'
import { createPolicy } from './editionPolicy'
import type { Feature } from '../shared/editions'

export const access = createPolicy(app.isPackaged, process.env.AURA_PREVIEW_EDITION)
type Handler = Parameters<typeof ipcMain.handle>[1]

// Select the required feature here in main, never from a renderer argument.
export function handleFeature(channel: string, feature: Feature, handler: Handler): void {
  ipcMain.handle(channel, access.guard(feature, handler))
}

// Register once per application process, even when a window is reopened.
export function registerEditionIpc(): void {
  ipcMain.handle('aura:edition:info', () => access.info)
  console.log('Aura POS edition:', access.info.edition)
}
