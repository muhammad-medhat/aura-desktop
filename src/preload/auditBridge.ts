import { contextBridge, ipcRenderer } from 'electron'
import { canExposeBridge } from './canExposeBridge'
import { actions, outcomes } from '../shared/audit.ts'
import type { AuditBridge, AuditResult } from '../shared/audit'

const bridge: AuditBridge = {
  async list(filter) {
    const failed = { ok:false, code:'FAILED' } as const
    try {
      const result: AuditResult = await ipcRenderer.invoke('aura:audit:list',filter)
      if (result.ok === false) {
        return result.code === 'FORBIDDEN' || result.code === 'INVALID' ?
          {ok:false,code:result.code} : failed
      }
      if (result.ok !== true || !Array.isArray(result.rows) || result.rows.length > 25 ||
          typeof result.more !== 'boolean') return failed
      const rows = result.rows.map(({id,createdAt,action,outcome,actorId,actor,targetId,target,oldRole,newRole}) => {
        if (!Number.isSafeInteger(id) || id < 1 || typeof createdAt !== 'string' ||
            !Number.isFinite(Date.parse(createdAt)) || !actions.includes(action) || !outcomes.includes(outcome) ||
            [actorId,targetId].some(v => v !== null && !Number.isSafeInteger(v)) ||
            [actor,target].some(v => v !== null && typeof v !== 'string') ||
            [oldRole,newRole].some(v => v !== null && v !== 'manager' && v !== 'cashier')) {
          throw Error('Invalid audit result')
        }
        return {id,createdAt,action,outcome,actorId,actor,targetId,target,oldRole,newRole}
      })
      return { ok:true,rows,more:result.more }
    } catch { return failed }
  }
}
if (canExposeBridge()) contextBridge.exposeInMainWorld('auraAudit',Object.freeze(bridge))
