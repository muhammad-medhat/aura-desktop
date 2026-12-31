import type { DatabaseSync } from 'node:sqlite'
import type { AuthenticatedUser } from '../../shared/auth'
import type { ReturnResult } from '../../shared/returns'
import type { PermissionService } from './permissionService'
import { createReturnsRepository } from '../database/returnsRepository.ts'

export type ReturnsService = ReturnType<typeof createReturnsRepository>

// Main process only. Capture a fresh session for each call, never for the lifetime
// of the service. Repository validation and authorization run before any commit.
export function createReturnsService(db:DatabaseSync, permissions:PermissionService):ReturnsService {
  function execute<T>(run:(repo:ReturnsService)=>ReturnResult<T>):ReturnResult<T> {
    try {
      const actor = permissions.requirePermission('sales.return')
      const {id,role} = actor
      if (!Number.isSafeInteger(id) || id<1 || (role!=='admin' && role!=='manager')) {
        return {ok:false,code:'FORBIDDEN'}
      }
      // A new login by the same employee is still a different session.
      function sameSession(resolve:()=>AuthenticatedUser):AuthenticatedUser {
        try {
          const current = resolve()
          if (current===actor && current.id===id && current.role===role) return current
        } catch {
          // Never disclose session details through a public result.
        }
        throw new Error('FORBIDDEN')
      }
      sameSession(()=>permissions.requirePermission('invoices.own'))
      const repo = createReturnsRepository(db,{
        requirePermission: key => sameSession(()=>permissions.requirePermission(key)),
        requireInvoice: owner => sameSession(()=>permissions.requireInvoice(owner))
      })
      // Preserve argument count. The repository validates exact records and
      // checks the copied refund list, avoiding reads of untrusted accessors here.
      return run(repo)
    } catch {
      return {ok:false,code:'FORBIDDEN'}
    }
  }

  const service:ReturnsService = {
    getInvoice(...args) { return execute(repo=>repo.getInvoice(...args)) },
    quoteReturn(...args) { return execute(repo=>repo.quoteReturn(...args)) },
    postReturn(...args) { return execute(repo=>repo.postReturn(...args)) },
    postRefund(...args) { return execute(repo=>repo.postRefund(...args)) },
    listHistory(...args) { return execute(repo=>repo.listHistory(...args)) }
  }
  return Object.freeze(service)
}
