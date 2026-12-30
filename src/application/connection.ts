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

  /** What was tracked belongs to the account that was connected, so it never outlives a change of token. Answers whether it is gone. */
  async function reset(): Promise<boolean> {
    try {
      await store.update(() => EMPTY_TRACKING)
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
    const stored = await credentials.store(token)
    if (!stored.ok) return stored
    if (await reset()) {
      await refresh()
      return ok(undefined)
    }
    // The new token must not run over another account's state. A refresh shows that neither account is connected.
    const cleared = await credentials.clear()
    if (cleared.ok) await refresh()
    return refuse('host-unavailable')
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
      await reset()
      await refresh()
      return ok(undefined)
    }
  }
}
