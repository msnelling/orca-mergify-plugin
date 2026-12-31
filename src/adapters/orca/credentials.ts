import type { OrcaWorkerApi } from 'orca/worker'
import { type Credentials, ok, refuse } from '../../application/ports.ts'

const TOKEN_KEY = 'mergify.token'
const LOGIN_KEY = 'mergify.login'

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
    login: async () => {
      try {
        return await orca.secrets.get(LOGIN_KEY)
      } catch {
        return null
      }
    },
    store: async (token, login) => {
      try {
        const { status } = await orca.host.call('secrets.protection')
        if (status === 'unavailable') return refuse('secrets-unavailable')
        // The login first: a token must never stand beside the login of another account.
        await orca.secrets.set(LOGIN_KEY, login)
        await orca.secrets.set(TOKEN_KEY, token)
        return ok(undefined)
      } catch {
        // The host's message could repeat the token, so it goes no further.
        return refuse('secrets-unavailable')
      }
    },
    clear: async () => {
      try {
        await orca.secrets.delete(LOGIN_KEY)
        await orca.secrets.delete(TOKEN_KEY)
        return ok(undefined)
      } catch {
        return refuse('secrets-unavailable')
      }
    }
  }
}
