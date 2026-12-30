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
  connectWithToken(token: string): Promise<Result<void>>
  connectWithCli(): Promise<Result<void>>
  disconnect(): Promise<Result<void>>
  /** For when Mergify rejected the token: the reason stays on show, and the account is left even when the token cannot be deleted. */
  dropRejectedToken(): Promise<Result<void>>
}

export function createConnection(deps: {
  credentials: Credentials
  verifier: TokenVerifier
  importer: TokenImporter
  store: TrackingStore
  resetBacklog: () => void
  /** Tells the watch of an account the user has connected, or left. */
  accountChanged: (connected: boolean) => void
  refresh: () => Promise<void>
}): Connection {
  const { credentials, verifier, importer, store, resetBacklog, accountChanged, refresh } = deps

  /** What was tracked, or listed, belongs to the account that was connected, so it never outlives a change of token. */
  async function reset(): Promise<void> {
    resetBacklog()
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
    // Only now: until the reset is through, the watch can still take up rows of the previous account.
    accountChanged(true)
    await refresh()
    return ok(undefined)
  }

  /** Without a token nothing tracked is shown, and connecting resets again, so a failed reset can wait. */
  function resetOnLeaving(): Promise<void> {
    return reset().catch(() => {})
  }

  return {
    connectWithToken,
    connectWithCli: async () => {
      const imported = await importer.importToken()
      return imported.ok ? connectWithToken(imported.value) : imported
    },
    disconnect: async () => {
      const cleared = await credentials.clear()
      if (!cleared.ok) return cleared
      await resetOnLeaving()
      accountChanged(false)
      await refresh()
      return cleared
    },
    dropRejectedToken: async () => {
      const cleared = await credentials.clear()
      // Even when it is still stored: the account is over, and a row left behind could still be asked about with it.
      await resetOnLeaving()
      await refresh()
      return cleared
    }
  }
}
