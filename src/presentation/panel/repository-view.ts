// The merge queue of one repository, laid out as Orca's own pull request sidebar is.
import type { CheckRow, ChecksTally, FixRequest, FixState, MergedRow, PullRequestRow, QueuePlace, RepositoryView, TestRow, TestsSection, WatchedSummary } from '../protocol.ts'
import { type Html, html, type Part } from './html.ts'
import { icon } from './icons.ts'
import { type PanelModel, type Press, TESTS } from './model.ts'
import { ago, ahead, badge, busyLine, button, capitalised, iconButton, type Look, opener, ordinal, refusalAt, section } from './parts.ts'

/** More tests than this are shown only when asked for. */
const TESTS_AT_FIRST = 5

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

function standingBadge({ kind, progress }: PullRequestRow): Html {
  switch (kind) {
    case 'draft':
      return badge('plain', 'Draft')
    case 'ready':
      return badge('plain', 'Not queued')
    case 'requested':
      return badge('warn', 'Joining queue')
    case 'queued':
      return badge('good', progress ? `${ordinal(progress.position)} in queue` : 'Queued')
    case 'left':
      return badge('bad', 'Left queue')
  }
}

function mainAction(model: PanelModel, { key, kind }: PullRequestRow, canFix: boolean): Part {
  switch (kind) {
    case 'ready':
      return button(model, 'merge', 'Add to merge queue', queue(key), 'Adding…')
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

function stateIcon({ kind, checks }: PullRequestRow): Html {
  if (kind === 'draft') return icon('git-pull-request-draft', 'faint')
  if (kind === 'left' || (checks !== null && checks.failed > 0)) return icon('circle-x', 'bad')
  return checks !== null && checks.running > 0 ? icon('circle', 'warn') : icon('git-pull-request', 'good')
}

/** One line for a pull request of the user's: what can be done about it takes the place of its state. */
function ownRow(model: PanelModel, row: PullRequestRow): Html {
  const { key, kind, number, title, branch, url } = row
  return html`<li id="own ${key}"><div class="row">${stateIcon(row)}${opener(model, key, url, html`<i>#${number}</i> ${title || branch}`)}
    ${kind === 'ready' ? button(model, 'secondary', 'Queue', queue(key), 'Adding…') : standingBadge(row)}</div>${refusalAt(model, key)}</li>`
}

/** What is not queued yet; those that are stand in the line. */
function waitingToJoin({ model }: Shown, rows: readonly PullRequestRow[]): Part {
  return rows.length > 0 && section('own', 'git-pull-request', 'Your other pull requests', rows.length, null, html`<ul>${rows.map((row) => ownRow(model, row))}</ul>`)
}

/** With no repository in focus: how things stand in each that is watched. */
export function overview(model: PanelModel, watching: readonly WatchedSummary[]): Html {
  if (watching.length === 0) return html`<p class="block quiet">None of your local repositories has a merge queue.</p>`
  return html`${watching.map(({ name, inLine, pullRequests }) => {
    const rows = pullRequests.length > 0 ? html`<ul>${pullRequests.map((row) => ownRow(model, row))}</ul>` : html`<p class="row"><span class="quiet">No pull requests of yours</span></p>`
    return section(`repository ${name}`, 'list-ordered', name.slice(name.indexOf('/') + 1), null, html`<span class="fact">${inLine === 0 ? 'Queue empty' : `${inLine} in queue`}</span>`, rows)
  })}`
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

/** `isUnread`: the queue could not be read, and a note says why. */
function lineSection(shown: Shown, { line, pause, defaultBranch, placeholder }: RepositoryView, focused: string | null, isUnread: boolean): Html {
  const count = placeholder === null ? line.length : null
  const into = pause ? badge('warn', 'Paused') : defaultBranch !== '' && html`<span class="fact">into ${defaultBranch}</span>`
  const content = (): Part => {
    if (isUnread) return html`<p class="row"><span class="quiet">The queue could not be read</span></p>`
    if (placeholder === 'loading') return busyLine('Reading the queue')
    if (line.length === 0) return html`<p class="row">${icon('circle-check', 'good')}<span class="grow quiet">Nothing is waiting to merge</span></p>`
    return html`<ul>${inBatches(line).map((places) => batch(shown, places, focused))}</ul>`
  }
  return section('line', 'list-ordered', 'Merge queue', count, into, html`${pause !== null && pause.reason !== null && html`<p class="note">${icon('pause')}<span>${pause.reason}</span></p>`}${content()}`)
}

// Tests, and what has merged

/** Leaves out the tests that a card above already shows. */
function testsSection(model: PanelModel, repository: string, { isLoaded, note, rows }: TestsSection, cards: readonly PullRequestRow[]): Html {
  const above = new Set(cards.flatMap(({ tests }) => tests.map(({ key }) => key)))
  const rest = rows.filter(({ key }) => !above.has(key))
  const shown = model.allTests ? rest : rest.slice(0, TESTS_AT_FIRST)
  const load: Press = { do: 'load-tests', repository }
  const isLoading = model.pending.has(JSON.stringify(load))
  const none = !isLoaded ? 'Not read yet' : above.size > 0 ? 'None besides those above' : 'None found'
  const content = (): Part => {
    if (!isLoaded && isLoading) return busyLine('Reading the test results')
    if (rest.length === 0) return html`<p class="row"><span class="quiet">${note ?? none}</span></p>`
    return html`<ul>${shown.map((row) => testItem(model, 'secondary', row, TESTS, null, false))}</ul>
      ${shown.length < rest.length && html`<div class="actions">${button(model, 'quiet', `Show all ${rest.length}`, { do: 'all-tests' })}</div>`}${note !== null && html`<p class="fine block">${note}</p>`}`
  }
  const title = above.size > 0 ? 'Other flaky tests' : 'Flaky tests'
  return section(TESTS, 'flask-conical', title, isLoaded && rest.length > 0 ? rest.length : null, iconButton(model, 'refresh-cw', 'Read the tests again', load), html`${content()}${refusalAt(model, TESTS)}`)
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
  return html`${cards.map((row) => card(shown, row))}${lineSection(shown, view, focused, placeholder === 'loading' && hasNotes)}${waitingToJoin(shown, others)}
    ${tests && testsSection(model, name, tests, cards)}${mergedSection(shown, name, merged)}`
}
