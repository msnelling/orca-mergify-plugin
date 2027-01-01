import {
  type Clock,
  type Credentials,
  EMPTY_TRACKING,
  type FixAgentLauncher,
  type MergeQueue,
  type Notice,
  type Notifier,
  ok,
  type PullRequestLocator,
  type TestHealth,
  type TokenImporter,
  type TokenVerifier,
  type TrackingState,
  type TrackingStore,
  type Workspaces
} from './ports.ts'

export type Call = { method: string; args: unknown[] }

/** Records every call to the port's methods, including those a test replaces later. */
function recorded<P extends object>(port: P): P & { calls: Call[] } {
  const calls: Call[] = []
  const methods = new Set<string | symbol>(Object.keys(port))
  return new Proxy(Object.assign(port, { calls }), {
    get(target, name) {
      const member: unknown = Reflect.get(target, name)
      if (!methods.has(name) || typeof member !== 'function') return member
      return (...args: unknown[]) => {
        calls.push({ method: String(name), args })
        return member(...args)
      }
    }
  })
}

export function fakeCredentials(token: string | null = null) {
  let stored = token
  let owner: string | null = null
  return recorded<Credentials>({
    token: async () => ok(stored),
    login: async () => owner,
    store: async (next, login) => {
      stored = next
      owner = login
      return ok(undefined)
    },
    clear: async () => {
      stored = null
      owner = null
      return ok(undefined)
    }
  })
}

export function fakeVerifier() {
  return recorded<TokenVerifier>({ verify: async () => ok({ login: 'octo-dev' }) })
}

export function fakeImporter() {
  return recorded<TokenImporter>({ importToken: async () => ok('mut_test_0000') })
}

export function fakeStore(initial: TrackingState = EMPTY_TRACKING) {
  // Cloned both ways, as real storage does, so no test passes through a shared reference.
  let saved = structuredClone(initial)
  const port = recorded<TrackingStore>({
    load: async () => structuredClone(saved),
    update: async (change) => {
      const latest = structuredClone(saved)
      const next = change(latest)
      if (next !== latest) saved = structuredClone(next)
      return structuredClone(saved)
    }
  })
  return Object.assign(port, { current: () => saved })
}

export function fakeWorkspaces() {
  const listeners = new Set<() => void>()
  const port = recorded<Workspaces>({
    local: async () => ok([]),
    projects: async () => ok([]),
    focused: async () => ok(null),
    open: async () => ok(undefined),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    subscribeFocus: () => () => {}
  })
  return Object.assign(port, {
    fire: () => {
      for (const listener of listeners) listener()
    }
  })
}

export function fakeLocator() {
  return recorded<PullRequestLocator>({
    repository: async () => ok(null),
    pullRequest: async () => ok(null),
    pullRequestByNumber: async () => ok(null),
    openPullRequests: async () => ok([]),
    branchPullRequest: async () => ok(null),
    forget: () => {}
  })
}

export function fakeMergeQueue() {
  return recorded<MergeQueue>({
    read: async () => ok({ places: [], batches: [], forming: [], pause: null }),
    unqueued: async () => ok(new Map()),
    departuresSince: async () => ok([]),
    merges: async () => ok([]),
    queue: async () => ok(undefined),
    dequeue: async () => ok(undefined)
  })
}

export function fakeTestHealth() {
  return recorded<TestHealth>({
    tests: async () => ok({ readings: [], truncated: false }),
    quarantines: async () => ok({ quarantines: [], truncated: false }),
    healthyCount: async () => ok(0),
    facts: async () => ok({ profile: null, changes: [], failures: [] }),
    lift: async () => ok(undefined),
    verdicts: async () => ok([]),
    failedTests: async () => ok([]),
    quarantine: async () => ok(undefined)
  })
}

export function fakeLauncher() {
  return recorded<FixAgentLauncher>({ launch: async () => ok({ workspaceId: 'identity:ws-fix', branch: null, agentStarted: true }) })
}

export function fakeNotifier() {
  const notices: Notice[] = []
  const port = recorded<Notifier>({
    notify: async (notice) => {
      notices.push(notice)
    }
  })
  return Object.assign(port, { notices })
}

export function fakeClock(start = 1_700_000_000_000) {
  let now = start
  const port = recorded<Clock>({ now: () => now })
  return Object.assign(port, {
    advance: (ms: number) => {
      now += ms
    }
  })
}
