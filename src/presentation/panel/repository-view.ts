// The merge queue of one repository, laid out as Orca's own pull request sidebar is.
import type { CheckRow, ChecksTally, FixRequest, FixState, MergedRow, PullRequestRow, QueuePlace, RepositoryView, TestRow, TestsSection, WatchedSummary } from '../protocol.ts'
import { type Html, html, type Part } from './html.ts'
import { icon } from './icons.ts'
import { type PanelModel, type Press, TESTS } from './model.ts'
import { ago, ahead, badge, busyLine, button, capitalised, iconButton, type Look, opener, ordinal, refusalAt, section, tab } from './parts.ts'

/** More tests than this are shown only when asked for. */
const TESTS_AT_FIRST = 15

type Shown = { model: PanelModel; now: number }

// Actions

const queue = (key: string): Press => ({ do: 'request', name: 'queue.add', input: { pullRequest: key }, subject: key })
const leave = (key: string): Press => ({ do: 'request', name: 'queue.remove', input: { pullRequest: key }, subject: key })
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
      return button(model, 'secondary', 'Leave merge queue', leave(key), 'Leaving…')
    case 'draft':
    case 'requested':
      return null
  }
}

/** A pull request in full: that of the focused workspace, and any that left the queue. */
function card({ model, now }: Shown, row: PullRequestRow): Html {
  const { key, kind, number, title, branch, url, projectId, updatedAt, checks, reason, tests, failedChecks } = row
  const canFix = [...tests, ...failedChecks].some((failure) => failure.canFix)
  // Not said again below when the reason names it.
  const unnamed = failedChecks.filter(({ name, canFix: fixable, fix }) => fixable || fix || !reason?.includes(name))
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
    ${tests.length + unnamed.length > 0 && html`<ul>${tests.map((test) => testItem(model, 'primary', test, key, projectId, true))}${unnamed.map((check) => checkItem(model, check, key, projectId))}</ul>`}
  </section>`
}

function stateIcon({ kind, checks, readiness }: PullRequestRow): Html {
  if (kind === 'draft') return icon('git-pull-request-draft', 'faint')
  if (kind === 'left' || (checks !== null && checks.failed > 0)) return icon('circle-x', 'bad')
  if (checks !== null && checks.running > 0) return icon('circle', 'warn')
  return kind === 'requested' || readiness === 'waiting' ? icon('clock', 'warn') : icon('git-pull-request', 'good')
}

/** One line for a pull request of the user's: what can be done about it takes the place of its state. */
function ownRow(model: PanelModel, row: PullRequestRow): Html {
  const { key, kind, readiness, number, title, branch, url } = row
  const label = readiness === 'waiting' ? 'Queue when ready' : 'Queue'
  return html`<li id="own ${key}"><div class="row">${stateIcon(row)}${opener(model, key, url, html`<i>#${number}</i> ${title || branch}`)}
    ${kind === 'open' ? button(model, readiness === 'waiting' ? 'quiet' : 'secondary', label, queue(key), 'Adding…') : standingBadge(row)}</div>${refusalAt(model, key)}</li>`
}

/** What is not queued yet; those that are stand in the line. */
function waitingToJoin({ model }: Shown, rows: readonly PullRequestRow[]): Part {
  return rows.length > 0 && section('own', 'git-pull-request', 'Your other pull requests', rows.length, null, html`<ul>${rows.map((row) => ownRow(model, row))}</ul>`)
}

// The line

/** The focused pull request has a card above, which takes its presses and their refusals. */
function placeRow({ model, now }: Shown, place: QueuePlace, isFocused: boolean): Html {
  const { key, number, title, url, author, isOwn, batch, checks, estimatedMergeAt } = place
  const state = checks?.failed ? icon('circle-x', 'bad') : batch === null ? icon('clock', 'faint') : icon('loader-circle', 'turning warn')
  return html`<li class="${isOwn ? 'own' : ''}" id="line ${key}"><div class="row">${state}
    ${opener(model, key, url, html`<i>#${number}</i> ${title}`)}
    ${(isOwn || author !== '') && html`<span class="fact">${isOwn ? 'You' : author}</span>`}${estimatedMergeAt !== null && html`<span class="fact time" title="Expected to merge">${ahead(estimatedMergeAt, now)}</span>`}
    ${isOwn && !isFocused && iconButton(model, 'x', `Take #${number} out of the merge queue`, leave(key))}</div>${!isFocused && refusalAt(model, key)}</li>`
}

/** Pull requests that are tested together, under the progress of their checks. */
function batch(shown: Shown, places: readonly QueuePlace[], focused: string | null): Html {
  const checks = places[0]?.checks
  const share = checks?.total ? Math.min(1, checks.passed / checks.total) : 0
  return html`<li class="batch"><ul>${places.map((place) => placeRow(shown, place, place.key === focused))}</ul>
    ${checks && html`<div class="progress"><span class="bar"><span class="${checks.failed > 0 ? 'fill bad' : 'fill'}" style="--share:${share.toFixed(3)}"></span></span><span class="fact">${checks.total > 0 ? `${checks.passed} of ${checks.total} checks` : 'Starting checks'}</span></div>`}</li>`
}

/** Neighbours of one batch together; one that still waits is alone. */
function inBatches(line: readonly QueuePlace[]): QueuePlace[][] {
  const batches: QueuePlace[][] = []
  for (const place of line) {
    const last = batches.at(-1)
    if (last && place.batch !== null && last[0]?.batch === place.batch) last.push(place)
    else batches.push([place])
  }
  return batches
}

function batches(shown: Shown, line: readonly QueuePlace[], focused: string | null): Html {
  return html`<ul>${inBatches(line).map((places) => batch(shown, places, focused))}</ul>`
}

function pauseNote(pause: RepositoryView['pause']): Part {
  return pause !== null && pause.reason !== null && html`<p class="note">${icon('pause')}<span>${pause.reason}</span></p>`
}

/** The queue of a repository that is not on show, in the same detail; `rest` is what stands below it. */
function otherQueue(shown: Shown, { name, line, pause }: WatchedSummary, rest: Part): Html {
  const length = line.length === 0 ? 'Queue empty' : `${line.length} in queue`
  const aside = html`${pause !== null && badge('warn', 'Paused')}<span class="fact">${length}</span>`
  return section(`repository ${name}`, 'list-ordered', name.slice(name.indexOf('/') + 1), null, aside, html`${pauseNote(pause)}${line.length > 0 && batches(shown, line, null)}${rest}`)
}

/** Below the repository on show: the others that have something in their queue. */
export function otherQueues(model: PanelModel, watching: readonly WatchedSummary[], now: number): Part {
  return watching.filter(({ line }) => line.length > 0).map((summary) => otherQueue({ model, now }, summary, null))
}

/** With no repository in focus: how things stand in each that is watched. */
export function overview(model: PanelModel, watching: readonly WatchedSummary[], now: number): Html {
  if (watching.length === 0) return html`<p class="block quiet">None of your local repositories has a merge queue.</p>`
  return html`${watching.map((summary) => {
    const { line, pullRequests } = summary
    const inLine = new Set(line.map(({ key }) => key))
    const others = pullRequests.filter(({ key }) => !inLine.has(key))
    const rest = pullRequests.length === 0 ? html`<p class="row"><span class="quiet">No pull requests of yours</span></p>` : others.length > 0 && html`<ul>${others.map((row) => ownRow(model, row))}</ul>`
    return otherQueue({ model, now }, summary, rest)
  })}`
}

/** `isUnread`: the queue could not be read, and a note says why. */
function lineSection(shown: Shown, { line, pause, defaultBranch, placeholder }: RepositoryView, focused: string | null, isUnread: boolean): Html {
  const into = pause ? badge('warn', 'Paused') : defaultBranch !== '' && html`<span class="fact">into ${defaultBranch}</span>`
  const content = (): Part => {
    if (isUnread) return html`<p class="row"><span class="quiet">The queue could not be read</span></p>`
    if (placeholder === 'loading') return busyLine('Reading the queue')
    if (line.length === 0) return html`<p class="row">${icon('circle-check', 'good')}<span class="grow quiet">Nothing is waiting to merge</span></p>`
    return batches(shown, line, focused)
  }
  return section('line', 'list-ordered', 'Merge queue', null, into, html`${pauseNote(pause)}${content()}`)
}

// The tests, and what has merged

export const loadTests = (repository: string): Press => ({ do: 'load-tests', repository })

function testsTab(model: PanelModel, repository: string, { isLoaded, note, rows }: TestsSection): Html {
  const shown = model.allTests ? rows : rows.slice(0, TESTS_AT_FIRST)
  const isLoading = model.pending.has(JSON.stringify(loadTests(repository)))
  const content = (): Part => {
    if (!isLoaded && isLoading) return busyLine('Reading the test results')
    if (rows.length === 0) return html`<p class="block quiet">${note ?? (isLoaded ? 'No flaky or broken tests.' : 'The test results have not been read.')}</p>`
    return html`<ul>${shown.map((row) => testItem(model, 'secondary', row, TESTS, null, false))}</ul>
      ${shown.length < rows.length && html`<div class="actions">${button(model, 'quiet', `Show all ${rows.length}`, { do: 'all-tests' })}</div>`}${note !== null && html`<p class="fine block">${note}</p>`}`
  }
  return html`${refusalAt(model, TESTS)}${content()}`
}

function mergedSection({ model, now }: Shown, repository: string, rows: readonly MergedRow[]): Part {
  if (rows.length === 0) return null
  const items = rows.map(({ number, title, url, author, at }) => {
    const key = `${repository}#${number}`
    return html`<li id="merged ${key}" class="${number === model.merged ? 'fresh' : ''}"><div class="row">${icon('git-merge', 'merged')}${opener(model, key, url, html`<i>#${number}</i> ${title}`)}<span class="fact">${author}</span><span class="fact time">${ago(at, now)}</span></div></li>`
  })
  return section('merged', 'git-merge', 'Recently merged', null, null, html`<ul>${items}</ul>`)
}

/** `elsewhere` says which other repositories are watched; `hasNotes` when something wrong is noted above. */
export function repositoryScreen(model: PanelModel, view: RepositoryView, elsewhere: string, hasNotes: boolean, now: number): Html {
  const { name, pullRequests, tests, merged, placeholder } = view
  const shown = { model, now }
  const cards = pullRequests.filter(({ isFocused, kind }) => isFocused || kind === 'left')
  const others = pullRequests.filter((row) => !cards.includes(row) && row.kind !== 'queued')
  const focused = pullRequests.find(({ isFocused }) => isFocused)?.key ?? null
  if (placeholder === 'no-queue') return html`${cards.map((row) => card(shown, row))}<p class="block quiet">This repository has no merge queue.${elsewhere}</p>`
  const isOnTests = tests !== null && model.tab === 'tests'
  return html`${tests && html`<nav class="tabs" aria-label="View">${tab(model, 'queue', 'Queue', placeholder === null ? view.line.length : null)}${tab(model, 'tests', 'Flaky tests', tests.isLoaded ? tests.rows.length : null)}</nav>`}
    ${isOnTests ? testsTab(model, name, tests) : html`${cards.map((row) => card(shown, row))}${lineSection(shown, view, focused, placeholder === 'loading' && hasNotes)}${waitingToJoin(shown, others)}${mergedSection(shown, name, merged)}`}`
}
