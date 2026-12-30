import {
  type Credentials,
  EMPTY_TRACKING,
  ok,
  type Refusal,
  refuse,
  type Result,
  type TokenImporter,
  type TokenVerifier,
  type TrackingStore,
  USER_TOKEN
} from './ports.ts'

/** A connection under way, at the step it has reached: getting hold of a token, then asking Mergify whose it is. With a refusal it stopped there. */
export type ConnectAttempt = { means: 'cli' | 'token'; step: 'credential' | 'account'; refusal: Refusal | null }
/** `login` is null while disconnected, and when it is not known whose token is stored. */
export type ConnectionState = { login: string | null; attempt: ConnectAttempt | null }

export type Connection = {
  /** Finds out who was signed in before the worker started. */
  restore(): Promise<void>
  state(): ConnectionState
  /** Connecting answers once connected, and leaves the refresh that follows running. An attempt that is abandoned, or overtaken by a later one, changes nothing. */
  connectWithToken(token: string): Promise<Result<void>>
  connectWithCli(): Promise<Result<void>>
  /** Gives up the attempt under way, or puts away one that was refused. */
  abandonAttempt(): void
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
  /** Hears of each change of state. */
  changed: () => void
  refresh: () => Promise<void>
  refreshInBackground: () => void
}): Connection {
  const { credentials, verifier, importer, store, resetBacklog, accountChanged, changed, refresh, refreshInBackground } = deps
  let state: ConnectionState = { login: null, attempt: null }

  function become(next: ConnectionState): void {
    state = next
    changed()
  }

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

  async function connect(means: ConnectAttempt['means'], obtainToken: () => Promise<Result<string>>): Promise<Result<void>> {
    const { login } = state
    let own: ConnectAttempt | null = null

    function reach(step: ConnectAttempt['step'], refusal: Refusal | null = null): void {
      own = { means, step, refusal }
      become({ login, attempt: own })
    }
    /** Whether the attempt still is the one on show: nothing may come of any other. */
    const isLive = () => state.attempt === own
    function stopAt(step: ConnectAttempt['step'], refused: { ok: false; refusal: Refusal }): Result<void> {
      if (!isLive()) return ok(undefined)
      reach(step, refused.refusal)
      return refused
    }

    async function run(): Promise<Result<void>> {
      reach('credential')
      const obtained = await obtainToken()
      if (!obtained.ok) return stopAt('credential', obtained)
      if (!isLive()) return ok(undefined)
      reach('account')
      const token = obtained.value
      const verified = await verifier.verify(token)
      if (!verified.ok) return stopAt('account', verified)
      // Before anything changes: the new token must never run over another account's state, and what has been read once can be reset.
      if (!(await canReadTracking())) return stopAt('account', { ok: false, refusal: { code: 'host-unavailable', detail: null } })
      if (!isLive()) return ok(undefined)
      const stored = await credentials.store(token, verified.value.login)
      if (!stored.ok) return stopAt('account', stored)
      await reset()
      // Only now: until the reset is through, the watch can still take up rows of the previous account.
      accountChanged(true)
      become({ login: verified.value.login, attempt: null })
      refreshInBackground()
      return ok(undefined)
    }

    try {
      return await run()
    } catch (error) {
      if (state.attempt && isLive()) reach(state.attempt.step, { code: 'unknown', detail: null })
      throw error
    }
  }

  function checked(pasted: string): Result<string> {
    const token = pasted.trim()
    return USER_TOKEN.test(token) ? ok(token) : refuse('invalid-token')
  }

  /** Without a token nothing tracked is shown, and connecting resets again, so a failed reset can wait. */
  function resetOnLeaving(): Promise<void> {
    return reset().catch(() => {})
  }

  return {
    restore: async () => {
      const login = await credentials.login()
      // Whoever has connected meanwhile is who is signed in.
      state = { ...state, login: state.login ?? login }
    },
    state: () => state,
    connectWithToken: (pasted) => connect('token', async () => checked(pasted)),
    connectWithCli: () =>
      connect('cli', async () => {
        const imported = await importer.importToken()
        return imported.ok ? checked(imported.value) : imported
      }),
    abandonAttempt: () => become({ ...state, attempt: null }),
    disconnect: async () => {
      const cleared = await credentials.clear()
      if (!cleared.ok) return cleared
      await resetOnLeaving()
      accountChanged(false)
      become({ login: null, attempt: null })
      await refresh()
      return cleared
    },
    dropRejectedToken: async () => {
      const cleared = await credentials.clear()
      // Even when it is still stored: the account is over, and a row left behind could still be asked about with it.
      await resetOnLeaving()
      become({ login: null, attempt: null })
      await refresh()
      return cleared
    }
  }
}
