import type { OrcaWorkerApi } from 'orca/worker'
import { type MockHost, type MockHostOptions, mockHost, mountWorker, type TestWorker } from 'orca/testing'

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
