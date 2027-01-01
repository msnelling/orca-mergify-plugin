// The composition root: it builds the adapters and use cases, and connects them to Orca. What to do
// is decided in the use cases, what to show in the presenter.
import type { OrcaWorkerApi } from 'orca/worker'
import { createLocalCli } from './adapters/local-cli.ts'
import { createMergifyClient, type FetchLike } from './adapters/mergify-http.ts'
import { describeError } from './adapters/describe-error.ts'
import { type ExecFile, nodeExecFile } from './adapters/node-exec.ts'
import { createOrcaBrowser } from './adapters/orca-browser.ts'
import { createCredentials } from './adapters/orca/credentials.ts'
import { createFixAgentLauncher } from './adapters/orca/fix-agent-launcher.ts'
import { createNotifier } from './adapters/orca/notifier.ts'
import { createSettings } from './adapters/orca/settings.ts'
import { createStatusBar } from './adapters/orca/status-bar.ts'
import { createTrackingStore } from './adapters/orca/tracking-store.ts'
import { createWorkspaces } from './adapters/orca/workspaces.ts'
import { createConnection } from './application/connection.ts'
import { createCurrentRepository } from './application/current-repository.ts'
import { createPullRequestDiscovery } from './application/discover-pull-requests.ts'
import { createFixDispatcher } from './application/dispatch-fix.ts'
import { createFixLookout } from './application/follow-fixes.ts'
import { type Clock, type Notifier, ok, type Result, refuse } from './application/ports.ts'
import { createPullRequestOpener } from './application/open-pull-request.ts'
import { createQueueActions } from './application/queue-pull-request.ts'
import { createMergeHistory } from './application/merge-history.ts'
import { createTestBacklog } from './application/test-backlog.ts'
import { createQueueWatch, type QueueWatch } from './application/watch-queue.ts'
import type { FixTarget } from './domain/fix-dispatch.ts'
import { type PullRequestRef, parseRepositoryKey, type RepositoryRef, repositoryKey } from './domain/queue.ts'
import { type PresenterInput, present, presentNotice, presentStatusBar, toActionResult } from './presentation/presenter.ts'
import type { ActionResult, FixRequest } from './presentation/protocol.ts'

/** What the worker reaches outside Orca. `schedule` answers how to cancel. */
export type Edge = { fetch: FetchLike; execFile: ExecFile; clock: Clock & { schedule(run: () => void, delayMs: number): () => void } }

/** Stops what `wire` started: Orca calls `deactivate` without arguments. */
let stop = (): void => {}

/** Registers every handler before it returns, so no request can arrive too early. */
export function wire(orca: OrcaWorkerApi, edge: Edge): void {
  const { clock } = edge
  const credentials = createCredentials(orca)
  const store = createTrackingStore(orca)
  const workspaces = createWorkspaces(orca)
  const settings = createSettings(orca)
  const statusBar = createStatusBar(orca)
  const notifier = createNotifier(orca, presentNotice)
  const mergify = createMergifyClient({ fetch: edge.fetch, token: () => credentials.token() })
  const cli = createLocalCli({ execFile: edge.execFile, clock })
  const history = createMergeHistory({ mergeQueue: mergify })

  /** A merge is also told to the panel, which draws it: the snapshot only has the pull request gone. */
  const announcer: Notifier = {
    notify: async (notice) => {
      if (notice.kind === 'merged') {
        const { repository, number } = notice.pullRequest
        orca.panels.post('pull-request.merged', { repository: repositoryKey(repository), number })
        history.outdate(repository)
      }
      await notifier.notify(notice)
    }
  }

  const watch = createQueueWatch({
    credentials,
    mergeQueue: mergify,
    testHealth: mergify,
    discovery: createPullRequestDiscovery({
      locator: cli,
      workspaces,
      shown: () => current.held()?.repository ?? null,
      includesOthers: async () => (await settings.read()).showPullRequestsFrom === 'everyone'
    }),
    lookout: createFixLookout({ locator: cli }),
    store,
    notifier: announcer,
    clock,
    intervals: async () => {
      const { activePollSeconds, idlePollSeconds } = await settings.read()
      return { activeMs: activePollSeconds * 1000, idleMs: idlePollSeconds * 1000 }
    },
    credentialRejected: async () => {
      await connection.dropRejectedToken()
    }
  })
  const current = createCurrentRepository({ workspaces, locator: cli, isConnected: () => watch.state().connected })
  const actions = createQueueActions({ credentials, mergeQueue: mergify, workspaces, locator: cli, store, clock, otherPullRequest: (key) => watch.state().others[key], refresh: (repository) => refresh({ repository }) })
  const backlog = createTestBacklog({
    testHealth: mergify,
    store,
    defaultBranch: (repository) => {
      const held = current.held()
      return held && repositoryKey(held.repository) === repositoryKey(repository) ? held.defaultBranch : ''
    },
    refresh: (repository) => refresh({ repository })
  })
  const connection = createConnection({
    credentials,
    verifier: mergify,
    importer: cli,
    store,
    resetReadings: () => {
      backlog.reset()
      history.reset()
    },
    accountChanged: watch.accountChanged,
    changed: publish,
    refresh: () => void logged(refresh({ full: true }))
  })
  const openPullRequest = createPullRequestOpener({ workspaces, browser: createOrcaBrowser({ execFile: edge.execFile }) })
  const dispatcher = createFixDispatcher({
    testHealth: mergify,
    launcher: createFixAgentLauncher(orca),
    workspaces,
    locator: cli,
    store,
    clock,
    preferences: async () => {
      const { fixAgent, fixPullRequestsAs } = await settings.read()
      return { agent: fixAgent, asDraft: fixPullRequestsAs === 'draft' }
    },
    refresh: () => refresh()
  })

  let stopped = false
  let cancelTimer = (): void => {}

  function scheduleNext(): void {
    if (stopped) return
    cancelTimer()
    cancelTimer = clock.schedule(() => void logged(refresh()), watch.nextDelayMs())
  }

  /** Everything that has the watch refresh goes through here, whoever asks: it can change when the next refresh is due. */
  async function thenReschedule<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run()
    } finally {
      scheduleNext()
    }
  }

  function refresh(options?: Parameters<QueueWatch['refresh']>[0]): Promise<void> {
    return thenReschedule(async () => {
      // Before anything is looked up again: what is on show and the watch share the answers of gh.
      if (options?.full) cli.forget()
      // First, as what is on show decides what the watch looks up. It may have been refused before.
      await current.follow()
      try {
        await watch.refresh(options)
      } finally {
        followMerges(options?.full ?? false)
      }
    })
  }

  /** The focused repository, once it is known to have a queue. */
  function focusedQueue(): RepositoryRef | null {
    const repository = current.held()?.repository
    if (!repository) return null
    const read = watch.state().repositories.some(({ ref, status }) => status === 'ok' && repositoryKey(ref) === repositoryKey(repository))
    return read ? repository : null
  }

  /** Nothing waits for the merges: they are told of when they come. */
  function followMerges(again: boolean): void {
    const repository = focusedQueue()
    if (repository && again) history.outdate(repository)
    void logged(history.follow(repository))
  }

  /** What is held of the workspace now focused is posted at once. Of another repository that may be old, so a refresh follows. */
  async function followFocus(): Promise<void> {
    const before = current.held()
    await current.follow()
    const now = current.held()
    // Unknown until now: its refresh is on its way already or, if the lookup was refused before, left to the next poll.
    if (before === undefined || !now) return
    if (before === null || repositoryKey(before.repository) !== repositoryKey(now.repository)) await refresh()
  }

  function logError(error: unknown): void {
    orca.log(describeError(error))
  }

  /** For work whose failure nobody is told of. */
  function logged(work: Promise<void>): Promise<void> {
    return work.catch(logError)
  }

  async function attempt<T>(run: () => Promise<Result<T>>): Promise<Result<T>> {
    try {
      return await run()
    } catch (error) {
      logError(error)
      return refuse('unknown')
    }
  }

  function view(): PresenterInput {
    const focused = current.held()
    return {
      watch: watch.state(),
      connection: connection.state(),
      settings: settings.held(),
      current: focused,
      backlog: backlog.current(),
      merged: focused ? history.held(focused.repository) : []
    }
  }

  function publish(): void {
    const input = view()
    orca.panels.post('state.changed', present(input))
    void statusBar.show(presentStatusBar(input))
  }

  function repositoryOf(key: string): Result<RepositoryRef> {
    const repository = parseRepositoryKey(key)
    return repository ? ok(repository) : refuse('unknown')
  }

  async function trackedPullRequest(key: string): Promise<Result<PullRequestRef>> {
    const row = (await store.load()).pullRequests[key]
    return row ? ok(row.ref) : refuse('no-pull-request')
  }

  async function fixTargetOf(request: FixRequest): Promise<Result<FixTarget>> {
    if (request.kind === 'check') {
      const pullRequest = await trackedPullRequest(request.pullRequest)
      return pullRequest.ok ? ok({ kind: 'check', pullRequest: pullRequest.value, checkName: request.checkName }) : pullRequest
    }
    const repository = repositoryOf(request.repository)
    return repository.ok ? ok({ kind: 'test', repository: repository.value, testName: request.testName, testId: request.testId }) : repository
  }

  function answer<Input>(run: (input: Input) => Promise<Result<unknown>>): (input: Input) => Promise<ActionResult> {
    return async (input) => toActionResult(await attempt(() => run(input)))
  }

  /** Orca shows nothing of what a command returns, so its outcome is notified. */
  function focusedCommand(command: 'queue' | 'dequeue', run: () => Promise<Result<PullRequestRef>>): () => Promise<void> {
    return async () => notifier.notify({ kind: 'command', command, result: await attempt(run) })
  }

  const restored = Promise.all([watch.restore(), connection.restore(), settings.read().catch(logError)])

  orca.panels.handle('state.get', async () => {
    await restored
    // The panel asks when it is shown, so what this answers is seen: the departures of one repository.
    const shown = current.held()
    if (shown) await logged(watch.markSeen(shown.repository))
    return present(view())
  })
  orca.panels.handle('state.refresh', answer(async () => ok(await refresh({ full: true }))))
  orca.panels.handle('connection.useCli', answer(() => connection.connectWithCli()))
  orca.panels.handle('connection.saveToken', answer(({ token }) => connection.connectWithToken(token)))
  orca.panels.handle(
    'connection.abandon',
    answer(async () => {
      connection.abandonAttempt()
      return ok(undefined)
    })
  )
  orca.panels.handle('connection.disconnect', answer(() => connection.disconnect()))
  orca.panels.handle(
    'settings.change',
    answer(async ({ key, value }) => {
      const changed = await settings.change(key, value)
      if (changed.ok) publish()
      return changed
    })
  )
  orca.panels.handle('pull-request.open', answer(({ pullRequest }) => openPullRequest(pullRequest)))
  orca.panels.handle('queue.add', answer(({ pullRequest }) => actions.queue(pullRequest)))
  orca.panels.handle('queue.remove', answer(({ pullRequest }) => actions.dequeue(pullRequest)))
  orca.panels.handle('departure.dismiss', answer(({ pullRequest }) => thenReschedule(() => watch.dismiss(pullRequest))))
  orca.panels.handle(
    'backlog.select',
    answer(async ({ repository }) => {
      const selected = repositoryOf(repository)
      if (!selected.ok) return selected
      await backlog.select(selected.value)
      // The watch, which tells of every other change, knows nothing of the backlog.
      publish()
      return ok(undefined)
    })
  )
  orca.panels.handle(
    'test.quarantine',
    answer(async ({ repository, testName }) => {
      const owner = repositoryOf(repository)
      return owner.ok ? backlog.quarantine(owner.value, testName) : owner
    })
  )
  orca.panels.handle(
    'test.lift',
    answer(async ({ repository, testId }) => {
      const owner = repositoryOf(repository)
      return owner.ok ? backlog.lift(owner.value, testId) : owner
    })
  )
  orca.panels.handle(
    'test.read',
    answer(async ({ repository, testId }) => {
      const owner = repositoryOf(repository)
      if (!owner.ok) return owner
      await backlog.readFacts(owner.value, testId)
      publish()
      return ok(undefined)
    })
  )
  orca.panels.handle(
    'fix.dispatch',
    answer(async (request) => {
      const target = await fixTargetOf(request)
      return target.ok ? dispatcher.dispatch(target.value, request.projectId) : target
    })
  )
  orca.panels.handle('fix.clear', answer(async ({ key }) => ok(await dispatcher.clear(key))))
  orca.panels.handle('fix.open', answer(({ workspaceId }) => workspaces.open(workspaceId)))

  orca.commands.register('queue', focusedCommand('queue', () => actions.queueFocused()))
  orca.commands.register('dequeue', focusedCommand('dequeue', () => actions.dequeueFocused()))
  orca.commands.register('refresh', () => logged(refresh({ full: true })))
  orca.commands.register('disconnect', async () => {
    const result = await attempt(() => connection.disconnect())
    if (!result.ok) await notifier.notify({ kind: 'disconnect-refused', refusal: result.refusal })
  })

  const subscriptions = [
    watch.subscribe(publish),
    current.subscribe(publish),
    history.subscribe(publish),
    settings.subscribe(() => {
      publish()
      // A refresh reads how often to poll, and by that decides anew when each repository is due.
      void logged(refresh())
    }),
    workspaces.subscribe(() => void logged(refresh({ full: true }))),
    workspaces.subscribeFocus(() => void logged(restored.then(followFocus)))
  ]
  stop = () => {
    stopped = true
    cancelTimer()
    for (const unsubscribe of subscriptions) unsubscribe()
  }

  void logged(restored.then(() => refresh()))
}

export default function activate(orca: OrcaWorkerApi): void {
  wire(orca, {
    fetch: globalThis.fetch,
    execFile: nodeExecFile,
    clock: {
      now: () => Date.now(),
      schedule: (run, delayMs) => {
        const timer = setTimeout(run, delayMs)
        return () => clearTimeout(timer)
      }
    }
  })
}

export function deactivate(): void {
  stop()
}
