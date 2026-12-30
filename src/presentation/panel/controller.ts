import type { PluginRequestOptions, PluginRequests } from 'orca'
import type { ActionResult, MergedPullRequest, Snapshot } from '../protocol.ts'
import { CONNECTION, INITIAL, type PanelModel, type Press, type RequestPress, TESTS } from './model.ts'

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

function hasUnseen(snapshot: Snapshot): boolean {
  return snapshot.status === 'connected' && typeof snapshot.repository === 'object' && snapshot.repository.unseenDepartures > 0
}

export function createController(host: Host): Controller {
  let model = INITIAL

  function change(next: Partial<PanelModel>): void {
    model = { ...model, ...next }
    host.draw(model)
  }

  function setPending(key: string, isPending: boolean): void {
    const pending = new Set(model.pending)
    if (isPending) pending.add(key)
    else pending.delete(key)
    change({ pending })
  }

  /** What a press left behind belongs to the connection and the repository it was made on, so it goes when either changes. */
  function show(next: Snapshot): void {
    const previous = model.snapshot
    const connectionChanged = next.status !== previous?.status
    change({
      snapshot: next,
      unreachable: false,
      ...(connectionChanged ? { draft: '', pasting: false } : {}),
      ...(placeOf(next) !== placeOf(previous) ? { refusal: null, testsOpen: false, merged: null } : {})
    })
  }

  async function load(): Promise<void> {
    change({ unreachable: false })
    try {
      show((await host.request('state.get')) as Snapshot)
    } catch {
      change({ unreachable: true })
    }
  }

  /** Everything asked of the worker goes through here: it shows as pending until answered, and a refusal or an unreachable worker is shown, never thrown. */
  async function ask(key: string, subject: string, name: keyof PluginRequests, input?: unknown): Promise<void> {
    if (model.pending.has(key)) return
    const place = placeOf(model.snapshot)
    // What is said late, of a repository or a connection that is no longer on show, would be taken to be about the one that is.
    const refuse = (message: string) => {
      if (placeOf(model.snapshot) === place) change({ refusal: { subject, message } })
    }
    change({ refusal: null })
    setPending(key, true)
    try {
      const result = (await host.request(name, input, PRESS_OPTIONS)) as ActionResult
      if (!result.ok && !TOLD_BY_SNAPSHOT.has(name)) refuse(result.message)
    } catch {
      refuse(WORKER_UNREACHABLE)
    } finally {
      setPending(key, false)
    }
  }

  const send = (press: RequestPress) => ask(JSON.stringify(press), press.subject, press.name, press.input)
  const submitToken = () => ask('token', CONNECTION, 'connection.saveToken', { token: model.draft })

  /** Orca allows this only while the press is being handled, so it is called before anything else. */
  async function open(url: string, subject: string): Promise<void> {
    const opening = host.openExternal(url)
    change({ refusal: null })
    const { opened, reason } = await opening.catch(() => ({ opened: false, reason: 'failed' }))
    if (!opened && reason !== 'cancelled') change({ refusal: { subject, message: 'Orca could not open the pull request.' } })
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
        return open(pressed.url, pressed.subject)
      case 'load':
        return load()
      case 'paste-token':
        return leaveAttempt(true)
      case 'leave-connect':
        return leaveAttempt(false)
      case 'retry-connect':
        return retryConnect()
      case 'show-tests':
        change({ testsOpen: true })
        return ask(JSON.stringify(pressed), TESTS, 'backlog.select', { repository: pressed.repository })
      case 'hide-tests':
        return change({ testsOpen: false })
    }
  }

  return {
    load,
    show: (next) => {
      show(next)
      // The worker takes `state.get` to mean that what it answers has been seen, and Orca closes the page of a panel that is hidden.
      if (hasUnseen(next)) void load()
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
    press
  }
}
