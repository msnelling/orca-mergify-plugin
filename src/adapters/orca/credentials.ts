import type { OrcaWorkerApi } from 'orca/worker'
import { type Credentials, ok, refuse } from '../../application/ports.ts'

const TOKEN_KEY = 'mergify.token'

/** Nothing here logs. */
export function createCredentials(orca: OrcaWorkerApi): Credentials {
  return {
    token: async () => {
      try {
        return ok(await orca.secrets.get(TOKEN_KEY))
      } catch {
        return refuse('secrets-unavailable')
      }
    },
    store: async (token) => {
      try {
        const { status } = await orca.host.call('secrets.protection')
        if (status === 'unavailable') return refuse('secrets-unavailable')
        await orca.secrets.set(TOKEN_KEY, token)
        return ok(undefined)
      } catch {
        // The host's message could repeat the token, so it goes no further.
        return refuse('secrets-unavailable')
      }
    },
    clear: async () => {
      try {
        await orca.secrets.delete(TOKEN_KEY)
        return ok(undefined)
      } catch {
        return refuse('secrets-unavailable')
      }
    }
  }
}
