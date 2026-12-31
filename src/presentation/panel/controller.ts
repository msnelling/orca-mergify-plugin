import type { PluginRequestOptions, PluginRequests } from 'orca'
import { DEFAULT_SETTINGS, type PluginSettings } from '../../application/settings.ts'
import type { ActionResult, MergedPullRequest, Snapshot } from '../protocol.ts'
import { CONNECTION, INITIAL, type PanelModel, type Press, type RequestPress, settingChange, settingSubject, TESTS } from './model.ts'

const WORKER_UNREACHABLE = "Orca could not reach the plugin's worker."
/** The longest wait Orca allows: most presses end with a refresh, which runs `gh` for each workspace. */
const PRESS_OPTIONS: PluginRequestOptions = { timeoutMs: 120_000 }
/** Why these were refused is in the snapshot, at the step that failed. */
const TOLD_BY_SNAPSHOT: ReadonlySet<keyof PluginRequests> = new Set(['connection.useCli', 'connection.saveToken'])
const MERGED_SHOWN_MS = 60_000

export type Host = {
  request(name: keyof PluginRequests, input?: unknown, options?: PluginRequestOptions): Promise<unknown>
  openExternal(url: string): Promise<{ opened: boolean; reason?: string }>
  draw(model: PanelModel): void
  schedule(run: () => void, delayMs: number): void
}

export type Controller = {
  load(): Promise<void>
  show(next: Snapshot): void
  merged(pullRequest: MergedPullRequest): void
  typed(draft: string): void
  submitToken(): Promise<void>
  changeSetting(key: string, value: string): Promise<void>
  press(press: Press): Promise<void>
}

/** The name of the repository on show, if one is. */
function shownRepository(snapshot: Snapshot | null): string | null {
  return snapshot?.status === 'connected' && typeof snapshot.repository === 'object' ? snapshot.repository.name : null
}

/** What a press is made on: the connection, and the repository on show. */
function placeOf(snapshot: Snapshot | null): string {
  return `${snapshot?.status} ${shownRepository(snapshot)}`
}

function needsTests(snapshot: Snapshot): boolean {
  return snapshot.status === 'connected' && typeof snapshot.repository === 'object' && snapshot.repository.tests?.isLoaded === false
}

/** Whether a departure is on the screen that the worker does not know has been seen. */
function showsUnseen({ snapshot, settingsOpen, tab }: PanelModel): boolean {
  if (snapshot?.status !== 'connected' || typeof snapshot.repository !== 'object' || settingsOpen) return false
  const { tests, unseenDepartures } = snapshot.repository
  return unseenDepartures > 0 && (tab === 'queue' || tests === null)
}

export function createController(host: Host): Controller {
  let model = INITIAL
  let testsAskedFor: string | null = null
  let settingChanges = 0

  function change(next: Partial<PanelModel>): void {
    model = { ...model, ...next }
    host.draw(model)
  }

  /** What a press left behind belongs to the connection and the repository it was made on, so it goes when either changes. */
  function show(next: Snapshot): void {
    const previous = model.snapshot
    const connectionChanged = next.status !== previous?.status
    if (connectionChanged) testsAskedFor = null
    change({
      snapshot: next,
      unreachable: false,
      ...(connectionChanged ? { draft: '', pasting: false, settingsOpen: false, tab: 'queue' as const } : {}),
      ...(placeOf(next) !== placeOf(previous) ? { refusal: null, testFilter: null, allTests: false, merged: null } : {})
    })
    loadTests()
  }

  async function load(): Promise<void> {
    change({ unreachable: false })
    try {
      show((await host.request('state.get')) as Snapshot)
    } catch {
      change({ unreachable: true })
    }
  }

  /** What is said late, of a repository or a connection that is no longer on show, would be taken to be about the one that is. */
  function refuserFor(subject: string): (message: string) => void {
    const place = placeOf(model.snapshot)
    return (message) => {
      if (placeOf(model.snapshot) === place) change({ refusal: { subject, message } })
    }
  }

  /** Everything asked of the worker goes through here: it shows as pending until answered, and a refusal or an unreachable worker is shown, never thrown. */
  async function ask(key: string, subject: string, name: keyof PluginRequests, input?: unknown): Promise<void> {
    if (model.pending.has(key)) return
    const refuse = refuserFor(subject)
    change({ refusal: null, pending: new Set([...model.pending, key]) })
    try {
      const result = (await host.request(name, input, PRESS_OPTIONS)) as ActionResult
      if (!result.ok && !TOLD_BY_SNAPSHOT.has(name)) refuse(result.message)
    } catch {
      refuse(WORKER_UNREACHABLE)
    } finally {
      change({ pending: new Set([...model.pending].filter((other) => other !== key)) })
      loadTests()
    }
  }

  const send = (press: RequestPress) => ask(JSON.stringify(press), press.subject, press.name, press.input)
  const submitToken = () => ask('token', CONNECTION, 'connection.saveToken', { token: model.draft })

  function settings(): PluginSettings {
    return model.snapshot?.status === 'connected' ? model.snapshot.settings : DEFAULT_SETTINGS
  }

  async function changeSetting(key: string, value: string): Promise<void> {
    const held = settings()
    if (!Object.hasOwn(held, key)) return
    const isNumber = typeof held[key as keyof PluginSettings] === 'number'
    settingChanges += 1
    await ask(settingChange(key, settingChanges), settingSubject(key), 'settings.change', { key, value: isNumber ? Number(value) : value })
  }

  /** Orca allows this only while the press is being handled, so it is called before anything else. */
  async function openInSystemBrowser(url: string, subject: string): Promise<void> {
    const opening = host.openExternal(url)
    const refuse = refuserFor(subject)
    change({ refusal: null })
    const { opened, reason } = await opening.catch(() => ({ opened: false, reason: 'failed' }))
    if (!opened && reason !== 'cancelled') refuse('Orca could not open the pull request.')
  }

  const attempt = () => (model.snapshot?.status === 'disconnected' ? model.snapshot.attempt : null)

  /** Back to the ways to connect, with the token field open or not. */
  async function leaveAttempt(pasting: boolean): Promise<void> {
    change({ pasting, draft: '', refusal: null })
    if (attempt()) await ask('abandon', CONNECTION, 'connection.abandon')
  }

  async function retryConnect(): Promise<void> {
    if (attempt()?.means !== 'token') await send({ do: 'request', name: 'connection.useCli', subject: CONNECTION })
    // The page may have been closed since the token was pasted, and what was typed went with it.
    else if (model.draft === '') await leaveAttempt(true)
    else await submitToken()
  }

  async function press(pressed: Press): Promise<void> {
    switch (pressed.do) {
      case 'request':
        return send(pressed)
      case 'open':
        if (settings().openPullRequestsIn === 'system browser') return openInSystemBrowser(pressed.url, pressed.pullRequest)
        return ask(JSON.stringify(pressed), pressed.pullRequest, 'pull-request.open', { pullRequest: pressed.pullRequest })
      case 'load':
        return load()
      case 'paste-token':
        return leaveAttempt(true)
      case 'leave-connect':
        return leaveAttempt(false)
      case 'retry-connect':
        return retryConnect()
      case 'load-tests':
        return ask(JSON.stringify(pressed), TESTS, 'backlog.select', { repository: pressed.repository })
      case 'show-settings':
        return change({ settingsOpen: true })
      case 'hide-settings':
        change({ settingsOpen: false })
        return tellSeen()
      case 'show-tab':
        change({ tab: pressed.tab })
        return tellSeen()
      case 'filter-tests':
        return change({ testFilter: pressed.filter === model.testFilter ? null : pressed.filter, allTests: false })
      case 'all-tests':
        return change({ allTests: true })
    }
  }

  /**
   * Once for each repository that comes on show: after that, the tests are read again on a press. One that comes back
   * while it is still being asked for waits for that answer, which the worker drops when it was asked for another since.
   */
  function loadTests(): void {
    const { snapshot, pending } = model
    const repository = shownRepository(snapshot)
    if (!snapshot || repository === null || repository === testsAskedFor || !needsTests(snapshot)) return
    const asking: Press = { do: 'load-tests', repository }
    if (pending.has(JSON.stringify(asking))) return
    testsAskedFor = repository
    void press(asking)
  }

  /** The worker takes `state.get` to mean that what it answers has been seen, and Orca closes the page of a panel that is hidden. */
  async function tellSeen(): Promise<void> {
    if (showsUnseen(model)) await load()
  }

  return {
    load,
    show: (next) => {
      show(next)
      void tellSeen()
    },
    merged: ({ repository, number }) => {
      if (repository !== shownRepository(model.snapshot)) return
      change({ merged: number })
      host.schedule(() => {
        if (model.merged === number) change({ merged: null })
      }, MERGED_SHOWN_MS)
    },
    typed: (draft) => change({ draft }),
    submitToken,
    changeSetting,
    press
  }
}
