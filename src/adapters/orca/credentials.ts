import type { OrcaWorkerApi } from 'orca/worker'
import { type Credentials, ok, refuse } from '../../application/ports.ts'

const TOKEN_KEY = 'mergify.token'

/** Nothing here logs. A failed `clear` rejects, so a token that is still stored never passes for removed. */
export function createCredentials(orca: OrcaWorkerApi): Credentials {
  return {
    token: async () => {
      try {
        return await orca.secrets.get(TOKEN_KEY)
      } catch {
        return null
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
    clear: () => orca.secrets.delete(TOKEN_KEY)
  }
}
