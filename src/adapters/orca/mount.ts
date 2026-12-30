import type { OrcaWorkerApi } from 'orca/worker'
import { hostError, type MockHost, type MockHostOptions, mockHost, mountWorker, type TestWorker } from 'orca/testing'

/** Test support: a host answer that fails with this error. */
export function throwing(code: string, message?: string): () => never {
  return () => {
    throw hostError(code, message)
  }
}

/** Test support: a host that does not answer. */
export const unavailable = throwing('unavailable')

/** Test support: a row of `workspace.list`, on this machine unless `hostId` says otherwise. */
export function workspaceRow({ id, branch, name = 'api-other', hostId = 'local' }: { id: string; branch: string | null; name?: string; hostId?: string | null }) {
  return { id, kind: 'worktree' as const, name, projectId: 'p-api', path: `/work/${name}`, branch, hostId }
}

/** Test support: the worker API Orca would pass, over a mock host, for an adapter to be built on. */
export async function mountOrca(hostOptions: MockHostOptions): Promise<{ orca: OrcaWorkerApi; host: MockHost; worker: TestWorker }> {
  const host = mockHost(hostOptions)
  let captured: OrcaWorkerApi | undefined
  const worker = await mountWorker(
    {
      default: (orca) => {
        captured = orca
      }
    },
    { host }
  )
  if (captured === undefined) throw new Error('the worker was not activated')
  return { orca: captured, host, worker }
}
