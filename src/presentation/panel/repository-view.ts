// The merge queue of one repository, laid out as Orca's own pull request sidebar is.
import type { CheckRow, ChecksTally, FixRequest, FixState, MergedRow, PullRequestRow, RepositoryView, TestRow, TestsSection, WatchedSummary } from '../protocol.ts'
import { isIn } from '../../domain/tracked-test.ts'
import { type Html, html, type Part } from './html.ts'
import { icon } from './icons.ts'
import { queueLine, type Shown } from './line-view.ts'
import { type PanelModel, type Press, TESTS } from './model.ts'
import { ago, badge, busyLine, button, capitalised, iconButton, leaveQueue, type Look, opener, ordinal, refusalAt, section, tab } from './parts.ts'

/** More tests than this are shown only when asked for. */
const TESTS_AT_FIRST = 15

// Actions

const queue = (key: string): Press => ({ do: 'request', name: 'queue.add', input: { pullRequest: key }, subject: key })
const dismiss = (key: string): Press => ({ do: 'request', name: 'departure.dismiss', input: { pullRequest: key }, subject: key })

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

function agentBadge(fix: FixState): Html | null {
  return fix && (fix.agentStarted ? badge('good', 'Agent working') : badge('warn', 'Agent did not start'))
}

/**
 * A row that opens to what can be done about it. `place` tells apart the rows of one test: two pull requests can fail on it.
 * `projectId` is the project of the row's pull request; null leaves the choice to the worker.
 */
function testItem(model: PanelModel, look: Look, row: TestRow, place: string, projectId: string | null, isOpen: boolean): Html {
  const { key, repository, testName, testId, health, impact, quarantined, canQuarantine, canFix, fix } = row
  const subject = `${place} ${key}`
  const request: FixRequest = { kind: 'test', repository, testName, testId, projectId }
  const controls: Part[] = [
    fixControls(model, look, { key, subject, canFix, fix, request }),
    canQuarantine && button(model, 'secondary', 'Quarantine', { do: 'request', name: 'test.quarantine', input: { repository, testName }, subject }, 'Quarantining…')
  ]
  const verdict = `${capitalised(health)}${impact === null ? '' : `, ${impact} impact`}`
  // The latest that was done about it takes the place of the verdict, which then stands in the opened row.
  const doing = agentBadge(fix) || (quarantined ? badge('plain', 'Quarantined') : null)
  const summary = html`${icon(health === 'broken' ? 'circle-x' : 'triangle-alert', health === 'broken' ? 'bad' : 'warn')}
    <span class="grow name" title="${testName}">${testName}</span>${doing ?? html`<span class="fact">${verdict}</span>`}`
  if (!controls.some(Boolean)) return html`<li id="${subject}"><div class="row">${summary}</div></li>`
  return html`<li id="${subject}"><details${isOpen && html` open`}><summary class="row">${summary}${icon('chevron-right', 'chevron')}</summary>
    ${doing !== null && html`<p class="fine verdict">${verdict}${quarantined && fix !== null && ', quarantined'}</p>`}<div class="actions">${controls}</div></details>${refusalAt(model, subject)}</li>`
}

function checkItem(model: PanelModel, { key, name, canFix, fix }: CheckRow, pullRequest: string, projectId: string | null): Html {
  const request: FixRequest = { kind: 'check', pullRequest, checkName: name, projectId }
  return html`<li id="failed ${key}"><div class="row">${icon('circle-x', 'bad')}<span class="grow name" title="${name}">${name}</span>${agentBadge(fix)}</div>
    ${(canFix || fix) && html`<div class="actions">${fixControls(model, 'primary', { key, subject: key, canFix, fix, request })}</div>`}${refusalAt(model, key)}</li>`
}

// The user's pull requests

function tally({ passed, failed, running }: ChecksTally): Html {
  return html`<p class="tally">${passed > 0 && html`<span>${icon('circle-check', 'good')}${passed} passing</span>`}${failed > 0 && html`<span>${icon('circle-x', 'bad')}${failed} failing</span>`}${running > 0 && html`<span>${icon('circle', 'warn')}${running} running</span>`}</p>`
}

function standingBadge({ kind, progress, readiness }: PullRequestRow): Html {
  switch (kind) {
    case 'draft':
      return badge('plain', 'Draft')
    case 'open':
      if (readiness === null) return badge('plain', 'Not queued')
      return readiness === 'ready' ? badge('good', 'Ready') : badge('warn', 'Waiting for conditions')
    case 'requested':
      return badge('warn', 'Joins when ready')
    case 'queued':
      return badge('good', progress ? `${ordinal(progress.position)} in queue` : 'Queued')
    case 'left':
      return badge('bad', 'Left queue')
  }
}

function mainAction(model: PanelModel, { key, kind, readiness }: PullRequestRow, canFix: boolean): Part {
  switch (kind) {
    case 'open':
      // Mergify takes the request at any time, and holds it until the conditions are met.
      return readiness === 'waiting' ? button(model, 'secondary', 'Queue when ready', queue(key), 'Asking…') : button(model, 'merge', 'Add to merge queue', queue(key), 'Adding…')
    case 'left':
      return button(model, canFix ? 'secondary' : 'merge', 'Add back to merge queue', queue(key), 'Adding…')
    case 'queued':
      return button(model, 'secondary', 'Leave merge queue', leaveQueue(key), 'Leaving…')
    case 'requested':
      return button(model, 'secondary', 'Cancel request', leaveQueue(key), 'Cancelling…')
    case 'draft':
      return null
  }
}

/** Those of the checks that the reason does not name. Longer names go first, as one may hold another. */
function unnamedIn(reason: string | null, checks: readonly CheckRow[]): Set<CheckRow> {
  let rest = reason ?? ''
  const unnamed = new Set<CheckRow>()
  for (const check of [...checks].sort((a, b) => b.name.length - a.name.length)) {
    if (rest.includes(check.name)) rest = rest.replace(check.name, '')
    else unnamed.add(check)
  }
  return unnamed
}

/** A pull request in full: that of the focused workspace, and any that left the queue. */
function card({ model, now }: Shown, row: PullRequestRow): Html {
  const { key, kind, number, title, branch, url, projectId, updatedAt, checks, reason, tests, failedChecks } = row
  const canFix = [...tests, ...failedChecks].some((failure) => failure.canFix)
  // Not said again below when the reason names it.
  const untold = unnamedIn(reason, failedChecks)
  const listed = failedChecks.filter((check) => check.canFix || check.fix || untold.has(check))
  return html`<section class="card" id="card ${key}">
    <div class="block">
      <div class="title">${icon(kind === 'draft' ? 'git-pull-request-draft' : 'git-pull-request', kind === 'left' ? 'bad' : '')}${opener(model, key, url, html`#${number}`)}${standingBadge(row)}
        <span class="aside">${kind === 'left' && iconButton(model, 'x', 'Dismiss', dismiss(key))}</span></div>
      <p class="headline">${title || branch}</p>
      ${updatedAt !== null && html`<p class="fine">Updated ${ago(updatedAt, now)}</p>`}
      ${reason && html`<p class="why">${capitalised(reason)}</p>`}
      ${mainAction(model, row, canFix)}${refusalAt(model, key)}
    </div>
    ${checks && checks.passed + checks.failed + checks.running > 0 && tally(checks)}
    ${tests.length + listed.length > 0 && html`<ul>${tests.map((test) => testItem(model, 'primary', test, key, projectId, true))}${listed.map((check) => checkItem(model, check, key, projectId))}</ul>`}
  </section>`
}

function stateIcon({ kind, checks, readiness }: PullRequestRow): Html {
  if (kind === 'draft') return icon('git-pull-request-draft', 'faint')
  if (kind === 'left' || (checks !== null && checks.failed > 0)) return icon('circle-x', 'bad')
  if (checks !== null && checks.running > 0) return icon('circle', 'warn')
  return kind === 'requested' || readiness === 'waiting' ? icon('clock', 'warn') : icon('git-pull-request', 'good')
}

/** What only the icon says where a button takes the place of the state. */
function checksSaid({ kind, checks }: PullRequestRow): Part {
  if (kind !== 'open' || checks === null || checks.failed + checks.running === 0) return null
  return html`<span class="spoken">${checks.failed > 0 ? 'Checks failed' : 'Checks running'}</span>`
}

/** One line for a pull request of the user's: what can be done about it takes the place of its state. */
function ownRow(model: PanelModel, row: PullRequestRow): Html {
  const { key, kind, readiness, number, title, branch, url } = row
  const label = readiness === 'waiting' ? 'Queue when ready' : 'Queue'
  return html`<li id="own ${key}"><div class="row">${stateIcon(row)}${opener(model, key, url, html`<i>#${number}</i> ${title || branch}`)}${checksSaid(row)}
    ${kind === 'open' ? button(model, readiness === 'waiting' ? 'quiet' : 'secondary', label, queue(key), 'Adding…', `#${number}`) : standingBadge(row)}</div>${refusalAt(model, key)}</li>`
}

/** What does not stand in the line. */
function waitingToJoin({ model }: Shown, rows: readonly PullRequestRow[]): Part {
  return rows.length > 0 && section('own', 'git-pull-request', 'Your other pull requests', rows.length, null, html`<ul>${rows.map((row) => ownRow(model, row))}</ul>`)
}

// The line

function pauseNote(pause: RepositoryView['pause']): Part {
  return pause !== null && pause.reason !== null && html`<p class="note">${icon('pause')}<span>${pause.reason}</span></p>`
}

/** The queue of a repository that is not on show, in the same detail; `rest` is what stands below it. */
function otherQueue(shown: Shown, summary: WatchedSummary, rest: Part): Html {
  const { name, reading, line, pause } = summary
  const length = reading === 'none' ? 'Could not be read' : line.length === 0 ? 'Queue empty' : `${line.length} in queue`
  const aside = html`${reading === 'outdated' && badge('warn', 'Outdated')}${pause !== null && badge('warn', 'Paused')}<span class="fact">${length}</span>`
  return section(`repository ${name}`, 'list-ordered', name.slice(name.indexOf('/') + 1), null, aside, html`${pauseNote(pause)}${line.length > 0 && queueLine(shown, summary, null)}${rest}`)
}

/** Below the repository on show: the others that have something in their queue. */
export function otherQueues(model: PanelModel, watching: readonly WatchedSummary[], now: number): Part {
  return watching.filter(({ line }) => line.length > 0).map((summary) => otherQueue({ model, now }, summary, null))
}

/** With no repository in focus: how things stand in each that is watched. */
export function overview(model: PanelModel, watching: readonly WatchedSummary[], now: number): Html {
  if (watching.length === 0) return html`<p class="block quiet">No merge queue was found for your local repositories.</p>`
  return html`${watching.map((summary) => {
    const { line, pullRequests } = summary
    const inLine = new Set(line.map(({ key }) => key))
    const others = pullRequests.filter(({ key }) => !inLine.has(key))
    const rest = pullRequests.length === 0 ? html`<p class="row"><span class="quiet">No pull requests of yours</span></p>` : others.length > 0 && html`<ul>${others.map((row) => ownRow(model, row))}</ul>`
    return otherQueue({ model, now }, summary, rest)
  })}`
}

function lineSection(shown: Shown, view: RepositoryView, focused: string | null): Html {
  const { line, pause, defaultBranch, placeholder } = view
  const into = pause ? badge('warn', 'Paused') : defaultBranch !== '' && html`<span class="fact">into ${defaultBranch}</span>`
  const content = (): Part => {
    if (placeholder === 'unreadable') return html`<p class="row"><span class="quiet">The queue could not be read</span></p>`
    if (placeholder === 'loading') return busyLine('Reading the queue')
    if (line.length === 0) return html`<p class="row">${icon('circle-check', 'good')}<span class="grow quiet">Nothing is waiting to merge</span></p>`
    return queueLine(shown, view, focused)
  }
  return section('line', 'list-ordered', 'Merge queue', null, into, html`${pauseNote(pause)}${content()}`)
}

// The tests, and what has merged

export const loadTests = (repository: string): Press => ({ do: 'load-tests', repository })

function testsTab(model: PanelModel, repository: string, { isLoaded, note, rows: all }: TestsSection): Html {
  const rows = all.filter((row) => isIn(row, null))
  const shown = model.allTests ? rows : rows.slice(0, TESTS_AT_FIRST)
  const isLoading = model.pending.has(JSON.stringify(loadTests(repository)))
  const content = (): Part => {
    if (!isLoaded && isLoading) return busyLine('Reading the test results')
    if (rows.length === 0) return html`<p class="block quiet">${note ?? (isLoaded ? 'No flaky or broken tests.' : 'The test results have not been read.')}</p>`
    return html`<ul>${shown.map((row) => testItem(model, 'secondary', { ...row, health: row.health ?? 'healthy', quarantined: isIn(row, 'quarantined') }, TESTS, null, false))}</ul>
      ${shown.length < rows.length && html`<div class="actions">${button(model, 'quiet', `Show all ${rows.length}`, { do: 'all-tests' })}</div>`}${note !== null && html`<p class="fine block">${note}</p>`}`
  }
  return html`${refusalAt(model, TESTS)}${content()}`
}

function mergedSection({ model, now }: Shown, repository: string, rows: readonly MergedRow[]): Part {
  if (rows.length === 0) return null
  const items = rows.map(({ number, title, url, author, at }) => {
    const key = `${repository}#${number}`
    return html`<li id="merged ${key}" class="${number === model.merged ? 'fresh' : ''}"><div class="row">${icon('git-merge', 'merged')}${opener(model, key, url, html`<i>#${number}</i> ${title}`)}<span class="fact author">${author}</span><span class="fact time">${ago(at, now)}</span></div></li>`
  })
  return section('merged', 'git-merge', 'Recently merged', null, null, html`<ul>${items}</ul>`)
}

/** `elsewhere` says which other repositories are watched. */
export function repositoryScreen(model: PanelModel, view: RepositoryView, elsewhere: string, now: number): Html {
  const { name, pullRequests, tests, merged, placeholder } = view
  const shown = { model, now }
  const cards = pullRequests.filter(({ isFocused, kind }) => isFocused || kind === 'left')
  const inLine = new Set(view.line.map(({ key }) => key))
  const others = pullRequests.filter((row) => !cards.includes(row) && !inLine.has(row.key))
  const focused = pullRequests.find(({ isFocused }) => isFocused)?.key ?? null
  if (placeholder === 'no-queue') return html`${cards.map((row) => card(shown, row))}<p class="block quiet">This repository has no merge queue.${elsewhere}</p>`
  const isOnTests = tests !== null && model.tab === 'tests'
  return html`${tests && html`<nav class="tabs" aria-label="View">${tab(model, 'queue', 'Queue', placeholder === null ? view.line.length : null)}${tab(model, 'tests', 'Flaky tests', tests.isLoaded ? tests.rows.filter((row) => isIn(row, null)).length : null)}</nav>`}
    ${isOnTests ? testsTab(model, name, tests) : html`${cards.map((row) => card(shown, row))}${lineSection(shown, view, focused)}${waitingToJoin(shown, others)}${mergedSection(shown, name, merged)}`}`
}
