import { type Credentials, EMPTY_TRACKING, ok, refuse, type Result, type TokenImporter, type TokenVerifier, type TrackingStore } from './ports.ts'

export type Connection = {
  isConnected(): Promise<boolean>
  connectWithToken(token: string): Promise<Result<void>>
  connectWithCli(): Promise<Result<void>>
  disconnect(): Promise<void>
}

const USER_TOKEN = /^mut_\S+$/

export function createConnection(deps: {
  credentials: Credentials
  verifier: TokenVerifier
  importer: TokenImporter
  store: TrackingStore
  refresh: () => Promise<void>
}): Connection {
  const { credentials, verifier, importer, store, refresh } = deps

  // What was tracked belongs to the account that was connected, so it never outlives a change of token.
  async function startAfresh(): Promise<void> {
    await store.update(() => EMPTY_TRACKING)
    await refresh()
  }

  async function connectWithToken(pasted: string): Promise<Result<void>> {
    const token = pasted.trim()
    if (!USER_TOKEN.test(token)) return refuse('invalid-token')
    const verified = await verifier.verify(token)
    if (!verified.ok) return verified
    const stored = await credentials.store(token)
    if (!stored.ok) return stored
    await startAfresh()
    return ok(undefined)
  }

  return {
    isConnected: async () => (await credentials.token()) !== null,
    connectWithToken,
    connectWithCli: async () => {
      const imported = await importer.importToken()
      return imported.ok ? connectWithToken(imported.value) : imported
    },
    disconnect: async () => {
      await credentials.clear()
      await startAfresh()
    }
  }
}
