import {
  type Credentials,
  EMPTY_TRACKING,
  ok,
  refuse,
  type Result,
  type TokenImporter,
  type TokenVerifier,
  type TrackingStore,
  USER_TOKEN
} from './ports.ts'

export type Connection = {
  isConnected(): Promise<boolean>
  connectWithToken(token: string): Promise<Result<void>>
  connectWithCli(): Promise<Result<void>>
  disconnect(): Promise<Result<void>>
}

export function createConnection(deps: {
  credentials: Credentials
  verifier: TokenVerifier
  importer: TokenImporter
  store: TrackingStore
  refresh: () => Promise<void>
}): Connection {
  const { credentials, verifier, importer, store, refresh } = deps

  /** What was tracked belongs to the account that was connected, so it never outlives a change of token. */
  async function reset(): Promise<void> {
    await store.update(() => EMPTY_TRACKING)
  }

  async function canReadTracking(): Promise<boolean> {
    try {
      await store.load()
      return true
    } catch {
      return false
    }
  }

  async function connectWithToken(pasted: string): Promise<Result<void>> {
    const token = pasted.trim()
    if (!USER_TOKEN.test(token)) return refuse('invalid-token')
    const verified = await verifier.verify(token)
    if (!verified.ok) return verified
    // Before anything changes: the new token must never run over another account's state, and what has been read once can be reset.
    if (!(await canReadTracking())) return refuse('host-unavailable')
    const stored = await credentials.store(token)
    if (!stored.ok) return stored
    await reset()
    await refresh()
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
      const cleared = await credentials.clear()
      if (!cleared.ok) return cleared
      // Without a token nothing tracked is shown, and connecting resets again, so a failed reset can wait.
      await reset().catch(() => {})
      await refresh()
      return ok(undefined)
    }
  }
}
