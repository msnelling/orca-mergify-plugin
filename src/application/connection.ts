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
  /** Forgets what was read for the account outside of the tracking. */
  resetReadings: () => void
  /** Tells the watch of an account the user has connected, or left. */
  accountChanged: (connected: boolean) => void
  /** Hears of each change of state. */
  changed: () => void
  /** Starts a full refresh, and does not wait for it. */
  refresh: () => void
}): Connection {
  const { credentials, verifier, importer, store, resetReadings, accountChanged, changed, refresh } = deps
  let state: ConnectionState = { login: null, attempt: null }
  /** Ends the attempt under way, if there is one. */
  let giveUp = (): void => {}
  let accountChange: Promise<unknown> = Promise.resolve()

  function become(next: ConnectionState): void {
    state = next
    changed()
  }

  /** What was tracked, or listed, belongs to the account that was connected, so it never outlives a change of token. */
  async function reset(): Promise<void> {
    resetReadings()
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

  /** One at a time: what is stored and what is tracked must be of the same account. */
  function changeAccount<T>(change: () => Promise<T>): Promise<T> {
    const changed = accountChange.then(change)
    accountChange = changed.catch(() => {})
    return changed
  }

  async function connect(means: ConnectAttempt['means'], obtainToken: () => Promise<Result<string>>): Promise<Result<void>> {
    giveUp()
    let step: ConnectAttempt['step'] = 'credential'
    let isLive = true
    const givenUp = new Promise<Result<void>>((resolve) => {
      giveUp = () => {
        isLive = false
        resolve(ok(undefined))
      }
    })

    function reach(next: ConnectAttempt['step'], refusal: Refusal | null = null): void {
      step = next
      become({ ...state, attempt: { means, step, refusal } })
    }
    function stop(refused: { ok: false; refusal: Refusal }): Result<void> {
      if (isLive) reach(step, refused.refusal)
      return refused
    }

    async function save(token: string, login: string): Promise<Result<void>> {
      if (!isLive) return ok(undefined)
      const stored = await credentials.store(token, login)
      if (!stored.ok) return stop(stored)
      await reset()
      // Given up while it was being saved.
      if (!isLive) return credentials.clear()
      // Only now: until the reset is through, the watch can still take up rows of the previous account.
      accountChanged(true)
      become({ login, attempt: null })
      refresh()
      return ok(undefined)
    }

    async function run(): Promise<Result<void>> {
      reach('credential')
      const obtained = await obtainToken()
      if (!obtained.ok) return stop(obtained)
      if (!isLive) return ok(undefined)
      reach('account')
      const token = obtained.value
      const verified = await verifier.verify(token)
      if (!verified.ok) return stop(verified)
      // Before anything changes: the new token must never run over another account's state, and what has been read once can be reset.
      if (!(await canReadTracking())) return stop({ ok: false, refusal: { code: 'host-unavailable', detail: null } })
      return changeAccount(() => save(token, verified.value.login))
    }

    // Giving up answers at once: the CLI, or Mergify, may still take a while.
    return Promise.race([
      givenUp,
      run().catch((error) => {
        stop({ ok: false, refusal: { code: 'unknown', detail: null } })
        throw error
      })
    ])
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
    abandonAttempt: () => {
      giveUp()
      become({ ...state, attempt: null })
    },
    disconnect: async () => {
      giveUp()
      const cleared = await changeAccount(async () => {
        const result = await credentials.clear()
        if (!result.ok) return result
        await resetOnLeaving()
        accountChanged(false)
        become({ login: null, attempt: null })
        return result
      })
      if (cleared.ok) refresh()
      return cleared
    },
    dropRejectedToken: async () => {
      const cleared = await changeAccount(async () => {
        const result = await credentials.clear()
        // Even when it is still stored: the account is over, and a row left behind could still be asked about with it.
        await resetOnLeaving()
        become({ ...state, login: null })
        return result
      })
      refresh()
      return cleared
    }
  }
}
