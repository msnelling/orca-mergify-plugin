// The panel's screens, as markup. Nothing here has state or touches the page.
import { USER_TOKEN } from '../../application/ports.ts'
import { AGENTS, BROWSERS, type PluginSettings } from '../../application/settings.ts'
import type { CheckRow, ConnectAttempt, FixRequest, FixState, QueueRow, ReadyRow, RepositoryView, Snapshot, TestRow, TestsSection } from '../protocol.ts'
import { type Html, html, type Part } from './html.ts'
import { CONNECTION, type PanelModel, type Press, settingSubject, TESTS } from './model.ts'

type Connected = Extract<Snapshot, { status: 'connected' }>
type Disconnected = Extract<Snapshot, { status: 'disconnected' }>
type Stop = 'done' | 'busy' | 'todo' | 'failed'
type Look = 'primary' | 'secondary' | 'quiet'

const list = new Intl.ListFormat('en-GB', { type: 'conjunction' })
/** More names than this are counted instead. */
const NAMED_AT_MOST = 3

/** `busy` is what the button says until the worker has answered. */
function button(model: PanelModel, look: Look, label: string, press: Press, busy = label): Html {
  const key = JSON.stringify(press)
  const isPending = model.pending.has(key)
  return html`<button type="button" class="${look}" data-press="${key}"${isPending && html` aria-disabled="true"`}>${isPending ? busy : label}</button>`
}

function refusalAt({ refusal }: PanelModel, subject: string): Part {
  return refusal?.subject === subject && html`<p class="refusal" role="alert">${refusal.message}</p>`
}

function notesOf(notes: readonly string[]): Part {
  return notes.length > 0 && html`<div class="notes">${notes.map((note) => html`<p>${note}</p>`)}</div>`
}

/** Text in which backquotes mark a command. */
function withCommands(text: string): Part {
  return text.split('`').map((piece, index) => (index % 2 === 1 ? html`<code>${piece}</code>` : piece))
}

const mergedText = (number: number) => `#${number} just merged`
const shortName = (repository: string) => repository.slice(repository.indexOf('/') + 1)

// Connecting

function stop(state: Stop, content: Part): Html {
  return html`<li class="stop ${state}"><span class="dot"></span>${content}</li>`
}

function busyLine(text: string): Html {
  return html`<ul class="lane">${stop('busy', text)}</ul>`
}

/** What the token field says of what has been typed so far. */
export function tokenHint(draft: string): { text: string; isWrong: boolean; isReady: boolean } {
  const typed = draft.trim()
  if (USER_TOKEN.test(typed)) return { text: 'Looks like a Mergify token.', isWrong: false, isReady: true }
  if (typed === '') return { text: 'Where you are logged in, `mergify auth token` prints it.', isWrong: false, isReady: false }
  if ('mut_'.startsWith(typed)) return { text: 'Personal tokens start with `mut_`', isWrong: false, isReady: false }
  return { text: 'Not a personal token: those start with `mut_`', isWrong: true, isReady: false }
}

function tokenForm({ draft, pending }: PanelModel): Html {
  const { text, isWrong, isReady } = tokenHint(draft)
  const isPending = pending.has('token')
  return html`<form id="token-form">
    <label for="token">Mergify token</label>
    <div class="field">
      <input id="token" type="password" placeholder="mut_…" autocomplete="off" spellcheck="false" aria-describedby="token-hint" aria-invalid="${isWrong ? 'true' : 'false'}">
      <button type="submit" class="secondary"${(!isReady || isPending) && html` disabled`}>${isPending ? 'Connecting…' : 'Connect'}</button>
    </div>
    <p id="token-hint" class="${isWrong ? 'hint wrong' : 'hint'}" role="status">${withCommands(text)}</p>
  </form>`
}

function connectScreen(model: PanelModel, { notes }: Disconnected): Html {
  return html`${notesOf(notes)}
    <div class="intro">
      <h1>Your merge queue, next to your code</h1>
      <p>See where your pull requests are, hear when one fails, and send an agent to fix a flaky test.</p>
    </div>
    <div class="actions">
      ${button(model, 'primary', 'Connect with Mergify CLI', { do: 'request', name: 'connection.useCli', subject: CONNECTION }, 'Connecting…')}
      ${!model.pasting && button(model, 'quiet', 'Paste a token', { do: 'paste-token' })}
    </div>
    ${model.pasting && tokenForm(model)}
    ${refusalAt(model, CONNECTION)}
    <footer><p>Your token stays in Orca's encrypted storage and is sent only to Mergify.</p></footer>`
}

const CHECKING = 'Checking it with Mergify'
const LOOKING = 'Looking through your repositories'
const CREDENTIAL_STOP: Record<ConnectAttempt['means'], { busy: string; done: string }> = {
  cli: { busy: 'Reading your CLI login', done: 'Found your CLI login' },
  token: { busy: 'Reading the token', done: 'Token read' }
}

function attemptScreen(model: PanelModel, { means, step, failure }: ConnectAttempt): Html {
  const credential = CREDENTIAL_STOP[means]
  const failed = failure && html`<strong>${failure.title}</strong>
    <p class="aside">${withCommands(failure.remedy)}</p>
    <div class="actions">
      ${failure.canRetry && button(model, 'primary', 'Try again', { do: 'retry-connect' })}
      ${button(model, failure.canRetry ? 'secondary' : 'primary', means === 'cli' ? 'Paste a token' : 'Use another token', { do: 'paste-token' })}
    </div>`
  const at = (busy: string) => (failed ? stop('failed', failed) : stop('busy', busy))
  return html`<header><h1>${failure ? 'Not connected' : 'Connecting'}</h1></header>
    <ul class="lane">
      ${step === 'credential' ? at(credential.busy) : stop('done', credential.done)}
      ${step === 'account' ? at(CHECKING) : stop('todo', 'Check it with Mergify')}
      ${stop('todo', 'Look through your repositories')}
    </ul>
    ${refusalAt(model, CONNECTION)}
    <footer>${button(model, 'quiet', failure ? 'Back' : 'Cancel', { do: 'leave-connect' })}</footer>`
}

// The queue

function ordinal(n: number): string {
  const teen = n % 100 >= 11 && n % 100 <= 13
  return `${n}${teen ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th')}`
}

function duration(ms: number): string {
  const minutes = Math.ceil(ms / 60_000)
  if (minutes < 60) return `${minutes} min`
  const rest = minutes % 60
  return `${Math.floor(minutes / 60)} h${rest === 0 ? '' : ` ${rest} min`}`
}

const EXTERNAL = html`<svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true"><path d="M4.5 2H2v8h8V7.5M7 2h3v3M10 2 5.5 6.5"/></svg>`

/** Opens the pull request in the browser. */
function pullRequestName({ key, number, branch, url }: ReadyRow): Html {
  const press: Press = { do: 'open', pullRequest: key, url }
  return html`<button type="button" class="name" title="Open ${branch} on GitHub" data-press="${JSON.stringify(press)}"><span><i>#${number}</i> ${branch}</span>${EXTERNAL}</button>`
}

/** The stretch of the lane between the default branch and the first in line: it fills as the checks pass. */
function stretch({ progress }: QueueRow, now: number): Html {
  const checks = progress?.checks?.total ? progress.checks : null
  const eta = progress?.estimatedMergeAt ?? null
  const share = checks ? Math.min(1, checks.passed / checks.total) : 0
  return html`<li class="stretch" id="stretch"><span class="fill" style="--share:${share.toFixed(3)}"></span>
    ${checks ? html`<p><strong>${checks.passed} of ${checks.total}</strong> checks passed</p>` : html`<p>Waiting for its checks to start</p>`}
    ${eta !== null && eta > now && html`<p>Merges in about ${duration(eta - now)}</p>`}</li>`
}

function place({ kind, progress }: QueueRow): string {
  if (kind === 'requested' || !progress) return 'Joining the queue'
  if (progress.position === 1) return 'First in line'
  const { checks, position } = progress
  return `${ordinal(position)} in line${checks?.total ? `, ${checks.passed} of ${checks.total} checks passed` : ''}`
}

function laneRow(id: string, look: string, name: Html, said: string, action: Part, refusal: Part): Html {
  return html`<li class="stop ${look}" id="${id}"><span class="dot"></span>
    <div class="pull-request"><div>${name}<p class="aside">${said}</p></div>${action}</div>${refusal}</li>`
}

function queuedRow(model: PanelModel, row: QueueRow): Html {
  const { key, kind } = row
  const leave = kind === 'queued' && button(model, 'quiet', 'Leave queue', { do: 'request', name: 'queue.remove', input: { pullRequest: key }, subject: key }, 'Leaving…')
  return laneRow(`lane-${key}`, kind, pullRequestName(row), place(row), leave, refusalAt(model, key))
}

function readyRow(model: PanelModel, row: ReadyRow): Html {
  const { key } = row
  const queue = button(model, 'primary', 'Queue', { do: 'request', name: 'queue.add', input: { pullRequest: key }, subject: key }, 'Queueing…')
  return laneRow(`lane-${key}`, 'ready', pullRequestName(row), 'Not queued', queue, refusalAt(model, key))
}

/** The pull requests of others between two of the user's own, or ahead of the first. */
function others(count: number): Part {
  return count > 0 && html`<li class="others"><span class="dot"></span>${count === 1 ? '1 other pull request' : `${count} other pull requests`}</li>`
}

function lane(model: PanelModel, { defaultBranch, queue, ready }: RepositoryView, now: number): Part {
  const inLane = queue.filter(({ kind }) => kind !== 'left')
  if (inLane.length + ready.length === 0 && model.merged === null) return null
  const [first] = inLane
  let last = 0
  const stops = inLane.map((row) => {
    const position = row.progress?.position ?? null
    const between = position === null ? 0 : position - last - 1
    last = position ?? last
    return [others(between), queuedRow(model, row)]
  })
  return html`<ul class="lane">
    <li class="stop target" id="target"><span class="${model.merged === null ? 'dot' : 'dot hit'}"></span><strong>${defaultBranch || 'Default branch'}</strong>
      ${model.merged !== null && html`<p class="aside">${mergedText(model.merged)}</p>`}</li>
    ${first?.progress?.position === 1 && stretch(first, now)}
    ${stops}
    ${ready.map((row) => readyRow(model, row))}
  </ul>`
}

// What failed

type Failure = { key: string; subject: string; canFix: boolean; fix: FixState; request: FixRequest }

function fixControls(model: PanelModel, look: Look, { key, subject, canFix, fix, request }: Failure): Part {
  if (fix) {
    return [
      button(model, 'secondary', 'Open its workspace', { do: 'request', name: 'fix.open', input: { workspaceId: fix.workspaceId }, subject }, 'Opening…'),
      button(model, 'quiet', 'Clear', { do: 'request', name: 'fix.clear', input: { key }, subject }, 'Clearing…')
    ]
  }
  return canFix && button(model, look, 'Fix with agent', { do: 'request', name: 'fix.dispatch', input: request, subject }, 'Starting an agent…')
}

function agentState(fix: FixState): string[] {
  if (!fix) return []
  return [fix.agentStarted ? 'agent working on it' : 'the agent did not start']
}

const capitalised = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

/**
 * `place` tells apart the rows of one test: two pull requests can fail on it. `projectId` is the project of the row's pull
 * request; null leaves the choice to the worker.
 */
function testItem(model: PanelModel, look: Look, row: TestRow, place: string, projectId: string | null): Html {
  const subject = `${place} ${row.key}`
  const { key, repository, testName, testId, health, impact, quarantined, canQuarantine, canFix, fix } = row
  const more = [...(impact ? [`${impact} impact`] : []), ...(quarantined ? ['quarantined'] : []), ...agentState(fix)]
  const request: FixRequest = { kind: 'test', repository, testName, testId, projectId }
  const controls: Part[] = [
    fixControls(model, look, { key, subject, canFix, fix, request }),
    canQuarantine && button(model, 'secondary', 'Quarantine', { do: 'request', name: 'test.quarantine', input: { repository, testName }, subject }, 'Quarantining…')
  ]
  return html`<li class="failure" id="${subject}"><div class="name" title="${testName}">${testName}</div>
    <p class="aside"><span class="${health}">${capitalised(health)}</span>${more.map((fact) => `, ${fact}`)}</p>
    ${controls.some(Boolean) && html`<div class="actions">${controls}</div>`}${refusalAt(model, subject)}</li>`
}

function checkItem(model: PanelModel, look: Look, { key, name, canFix, fix }: CheckRow, pullRequest: string, projectId: string | null): Html {
  const state = agentState(fix)
  const request: FixRequest = { kind: 'check', pullRequest, checkName: name, projectId }
  return html`<li class="failure" id="failed-${key}"><div class="name" title="${name}">${name}</div>
    ${state.length > 0 && html`<p class="aside">${capitalised(state.join())}</p>`}
    <div class="actions">${fixControls(model, look, { key, subject: key, canFix, fix, request })}</div>${refusalAt(model, key)}</li>`
}

/** A pull request that left the queue: off the lane, with what made it fail and what can be done about that. */
function departure(model: PanelModel, row: QueueRow): Html {
  const { key, projectId, reason, tests, checks } = row
  const actedOn = checks.filter(({ canFix, fix }) => canFix || fix)
  const named = checks.filter((check) => !actedOn.includes(check) && !reason?.includes(check.name)).map(({ name }) => name)
  const offersFix = [...tests, ...checks].some(({ canFix }) => canFix)
  return html`<section class="departure" id="left-${key}"><span class="dot"></span>
    ${pullRequestName(row)}
    <p class="why">Left the queue${reason && `. ${capitalised(reason)}`}</p>
    ${named.length > 0 && html`<p class="aside">Failed: ${list.format(named)}</p>`}
    ${tests.length + actedOn.length > 0 && html`<ul class="failures">
      ${tests.map((test) => testItem(model, 'primary', test, key, projectId))}
      ${actedOn.map((check) => checkItem(model, 'primary', check, key, projectId))}
    </ul>`}
    <div class="actions">
      ${button(model, offersFix ? 'secondary' : 'primary', 'Requeue', { do: 'request', name: 'queue.add', input: { pullRequest: key }, subject: key }, 'Queueing…')}
      ${button(model, 'quiet', 'Dismiss', { do: 'request', name: 'departure.dismiss', input: { pullRequest: key }, subject: key }, 'Dismissing…')}
    </div>${refusalAt(model, key)}</section>`
}

/** Leaves out the tests that a departure above already shows. */
function testsArea(model: PanelModel, repository: string, { note, rows }: TestsSection, departures: readonly QueueRow[]): Html {
  const above = new Set(departures.flatMap(({ tests }) => tests.map(({ key }) => key)))
  const rest = rows.filter(({ key }) => !above.has(key))
  const title = above.size > 0 ? 'Other flaky and broken tests' : 'Flaky and broken tests'
  const show: Press = { do: 'show-tests', repository }
  const isShown = model.testsOpen && !model.pending.has(JSON.stringify(show))
  const toggle = isShown ? button(model, 'quiet', 'Hide', { do: 'hide-tests' }) : button(model, 'quiet', 'Show', show, 'Loading…')
  const isAllAbove = rows.length > 0 && rest.length === 0
  return html`<section class="tests"><div class="heading"><h2>${title}</h2>${toggle}</div>
    ${model.testsOpen && html`${note !== null && html`<p class="aside">${note}</p>`}${isAllAbove && html`<p class="aside">None besides those above.</p>`}
      ${rest.length > 0 && html`<ul class="failures">${rest.map((row) => testItem(model, 'secondary', row, TESTS, null))}</ul>`}`}
    ${refusalAt(model, TESTS)}</section>`
}

// The connected panel

function stillWatching(watching: readonly string[]): string {
  if (watching.length === 0) return ''
  const where = watching.length > NAMED_AT_MOST ? `${watching.length} other repositories` : list.format(watching.map(shortName))
  return ` You will still hear about your pull requests in ${where}.`
}

function empty(text: string): Html {
  return html`<p class="empty">${text}</p>`
}

function placeholder(kind: RepositoryView['placeholder'], watching: readonly string[]): Part {
  switch (kind) {
    case 'loading':
      return busyLine('Reading the queue')
    case 'nothing':
      return empty('Nothing is queued or ready to queue. Pull requests of your workspaces show up here.')
    case 'no-queue':
      return empty(`This repository has no merge queue.${stillWatching(watching)}`)
    case null:
      return null
  }
}

function footer(model: PanelModel, said: string | null): Html {
  return html`<footer>${said !== null && html`<p>${said}</p>`}${button(model, 'quiet', 'Settings', { do: 'show-settings' })}</footer>`
}

const accountOf = ({ login }: Connected) => (login === null ? 'Connected to Mergify' : `Signed in as ${login}`)

type Option = { value: string | number; label: string }

const BROWSER_LABELS: Record<PluginSettings['openPullRequestsIn'], string> = { 'system browser': 'Your default browser', 'orca browser': 'A pane in Orca' }
const AGENT_LABELS: Record<PluginSettings['fixAgent'], string> = {
  claude: 'Claude', codex: 'Codex', gemini: 'Gemini', opencode: 'OpenCode', cursor: 'Cursor', copilot: 'Copilot'
}
const ACTIVE_CHOICES = [10, 30, 60, 120, 300, 600]
const IDLE_CHOICES = [60, 300, 600, 1800, 3600]

function interval(seconds: number): string {
  const [count, unit] = seconds % 3600 === 0 ? [seconds / 3600, 'hour'] : seconds % 60 === 0 ? [seconds / 60, 'minute'] : [seconds, 'second']
  return `${count} ${unit}${count === 1 ? '' : 's'}`
}

/** Also offers the value that is set, which may be another on Orca's own settings page. */
function intervals(choices: readonly number[], set: number): Option[] {
  return [...new Set([...choices, set])].sort((a, b) => a - b).map((value) => ({ value, label: interval(value) }))
}

function labelled<Value extends string>(values: readonly Value[], labels: Record<Value, string>): Option[] {
  return values.map((value) => ({ value, label: labels[value] }))
}

function setting(model: PanelModel, settings: PluginSettings, key: keyof PluginSettings, label: string, options: readonly Option[], hint: Part = null): Html {
  const id = `setting-${key}`
  return html`<div class="setting"><label for="${id}">${label}</label>
    <select id="${id}" name="${key}"${model.pending.has(settingSubject(key)) && html` aria-disabled="true"`}>${options.map(
      ({ value, label: said }) => html`<option value="${value}"${settings[key] === value && html` selected`}>${said}</option>`
    )}</select>${hint}${refusalAt(model, settingSubject(key))}</div>`
}

function settingsScreen(model: PanelModel, snapshot: Connected): Html {
  const { settings } = snapshot
  const signIn = settings.openPullRequestsIn === 'orca browser' && html`<p class="hint">Private pull requests need you to be signed in to GitHub in Orca's browser.</p>`
  return html`<header><h1>Settings</h1>${button(model, 'quiet', 'Done', { do: 'hide-settings' })}</header>
    ${setting(model, settings, 'openPullRequestsIn', 'Open pull requests in', labelled(BROWSERS, BROWSER_LABELS), signIn)}
    ${setting(model, settings, 'fixAgent', 'Fix tests with', labelled(AGENTS, AGENT_LABELS))}
    ${setting(model, settings, 'activePollSeconds', 'While you have something queued, check every', intervals(ACTIVE_CHOICES, settings.activePollSeconds))}
    ${setting(model, settings, 'idlePollSeconds', 'The rest of the time, check every', intervals(IDLE_CHOICES, settings.idlePollSeconds))}
    <div class="account"><p>${accountOf(snapshot)}</p>${button(model, 'secondary', 'Disconnect', { do: 'request', name: 'connection.disconnect', subject: CONNECTION }, 'Disconnecting…')}</div>
    ${refusalAt(model, CONNECTION)}`
}

function repositoryScreen(model: PanelModel, view: RepositoryView, { notes, watching }: Connected, now: number): Html {
  const { name, queue, tests } = view
  const departures = queue.filter(({ kind }) => kind === 'left')
  const queued = queue.filter(({ kind }) => kind === 'queued').length
  return html`<header><h1 title="${name}">${shortName(name)}</h1>${queued > 0 && html`<p>${queued} of yours in the queue</p>`}</header>
    ${notesOf(notes)}
    ${departures.map((row) => departure(model, row))}
    ${lane(model, view, now) || placeholder(view.placeholder, watching)}
    ${tests && testsArea(model, name, tests, departures)}`
}

function connectedScreen(model: PanelModel, snapshot: Connected, now: number): Html {
  const { notes, watching, repository } = snapshot
  const account = accountOf(snapshot)
  if (repository === 'unknown' && notes.length === 0) {
    return html`<ul class="lane">${stop('done', account)}${stop('busy', LOOKING)}</ul>${footer(model, null)}`
  }
  if (typeof repository === 'object') return html`${repositoryScreen(model, repository, snapshot, now)}${footer(model, account)}`
  return html`${notesOf(notes)}
    ${repository === 'none' && empty(`Go to a workspace of a local GitHub repository to see its merge queue.${stillWatching(watching)}`)}
    ${footer(model, account)}`
}

function screen(model: PanelModel, now: number): Html {
  const { snapshot, unreachable } = model
  if (snapshot === null) {
    if (!unreachable) return busyLine('Loading')
    return html`<p class="refusal" role="alert">Orca could not reach the plugin's worker.</p><div class="actions">${button(model, 'secondary', 'Try again', { do: 'load' })}</div>`
  }
  if (snapshot.status === 'connected' && model.settingsOpen) return settingsScreen(model, snapshot)
  if (snapshot.status === 'connected') return connectedScreen(model, snapshot, now)
  return snapshot.attempt ? attemptScreen(model, snapshot.attempt) : connectScreen(model, snapshot)
}

/** What is told to a screen reader as it happens; the rest it finds on the screen, and refusals are alerts of their own. */
function spoken({ snapshot, merged }: PanelModel): string {
  if (snapshot === null) return ''
  if (snapshot.status === 'connected') {
    if (merged !== null) return mergedText(merged)
    return snapshot.repository === 'unknown' && snapshot.notes.length === 0 ? LOOKING : ''
  }
  if (!snapshot.attempt) return ''
  const { means, step, failure } = snapshot.attempt
  if (failure) return `${failure.title} ${failure.remedy.replaceAll('`', '')}`
  return step === 'credential' ? CREDENTIAL_STOP[means].busy : CHECKING
}

/** The whole panel. A refusal whose subject has gone from the screen is shown at the top. */
export function view(model: PanelModel, now: number): Html {
  const drawn = screen(model, now)
  const isPlaced = model.refusal === null || drawn.markup.includes('role="alert"')
  return html`<p id="spoken" class="spoken" role="status">${spoken(model)}</p>
    ${!isPlaced && html`<p class="refusal" role="alert">${model.refusal?.message ?? ''}</p>`}${drawn}`
}
