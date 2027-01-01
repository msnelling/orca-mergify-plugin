import type { ConnectAttempt as Attempt, ConnectionState } from '../application/connection.ts'
import type { CurrentRepository, FocusedRepository } from '../application/current-repository.ts'
import {
  type Notice,
  type QueueReading,
  type Refusal,
  type RefusalCode,
  type Result,
  STATUS_TEXT_LIMIT,
  type StatusBarModel,
  type TrackedPullRequest
} from '../application/ports.ts'
import type { PluginSettings } from '../application/settings.ts'
import type { BacklogView } from '../application/test-backlog.ts'
import { flatten } from '../domain/text.ts'
import { mayFix, type TrackedTest } from '../domain/tracked-test.ts'
import type { RepositoryStatus, WatchedRepository, WatchState } from '../application/watch-queue.ts'
import { pullRequestOf } from '../application/workspace-pull-request.ts'
import { type FixDispatch, type FixStage, type FixTarget, fixStage, fixTargetKey, mayRetry, targetRepository } from '../domain/fix-dispatch.ts'
import { type PullRequestPhase, phaseOf, pullRequestKey, pullRequestUrl, type QueueBatch, type QueueEntry, type QueueMerge, type QueuePlace as Place, type QueueStanding, type RepositoryRef, repositoryKey } from '../domain/queue.ts'
import { offersCheckFix, offersFix, offersQuarantine, type TestVerdict } from '../domain/test-health.ts'
import type { ActionResult, BatchRow, CheckRow, ConnectAttempt, ConnectFailure, FixState, PullRequestRow, QueuePlace, QueueProgress, RepositoryView, Snapshot, TestRow, TestsSection, WatchedSummary } from './protocol.ts'
import { type FixOffer, figuresOf, lacksQuarantine, trackedTestRow } from './tests-presenter.ts'
import { cut } from './text.ts'

export type PresenterInput = {
  watch: WatchState
  connection: ConnectionState
  settings: PluginSettings
  current: CurrentRepository
  backlog: BacklogView | null
  /** The latest merges in the current repository, newest first. */
  merged: QueueMerge[]
}

/** The repository on show: null when there is none, undefined while that is not known. */
type Shown = RepositoryRef | null | undefined
type Left = Extract<QueueStanding, { kind: 'left' }>
type LeftRow = TrackedPullRequest & { standing: Left }

/** What the rows that can be acted on share. */
type Offers = {
  dispatches: readonly FixDispatch[]
  /** When the test of this id last failed, in epoch milliseconds: null unless the facts held of it tell. */
  lastFailureAt: (testId: string) => number | null
  /** False when the plan of the repository on show is known not to include it. */
  quarantine: boolean
}

const REASON_LIMIT = 120
const TOOLTIP_REFRESH = 'Mergify: press to refresh'
const KIND_ORDER: Record<PullRequestPhase, number> = { left: 0, queued: 1, requested: 2, open: 3, draft: 4 }

const SENTENCES: Record<RefusalCode, string> = {
  'not-connected': 'Mergify is not connected.',
  'credential-rejected': 'Mergify rejected the token.',
  'secrets-unavailable': 'Orca cannot reach its secret storage.',
  'invalid-token': 'This is not a Mergify user token.',
  'cli-missing': 'A required command line tool was not found.',
  'cli-not-logged-in': 'A required command line tool is not logged in.',
  'repository-inaccessible': 'This repository is not accessible with this token.',
  'no-merge-queue': 'This repository has no Mergify queue.',
  'already-queued': 'This pull request is already in the queue.',
  'queue-requested': 'This pull request has already been asked to join the queue.',
  'leaving-queue': 'This pull request is still leaving the queue.',
  'not-queueable': 'Mergify cannot queue this pull request.',
  'not-queued': 'This pull request is not in the queue.',
  'draft-pull-request': 'This pull request is a draft. Mark it as ready for review first.',
  'pull-request-not-found': 'Mergify cannot find this pull request.',
  'command-restricted': 'Mergify does not allow you to run this command here.',
  'write-role-required': 'This needs write access to the repository.',
  'configuration-invalid': 'The Mergify configuration of this repository is invalid.',
  'quarantine-not-in-plan': "Test Engine quarantine is not part of this organisation's Mergify plan.",
  'test-engine-not-set-up': 'Test Engine is not set up for this repository.',
  'branch-not-tracked': "Mergify does not track tests on this repository's default branch.",
  'already-quarantined': 'This test is already quarantined.',
  'not-quarantined': 'This test is not quarantined.',
  'ambiguous-test-name': 'More than one test has this name.',
  'rate-limited': 'Mergify is limiting requests; try again shortly.',
  unavailable: 'Mergify is not answering.',
  'unexpected-response': 'Mergify answered in a way the plugin does not understand.',
  'no-pull-request': 'No pull request was found for this.',
  'no-workspace': 'No workspace is focused.',
  'no-project': 'No local project holds this repository.',
  'no-default-branch': 'The default branch of this repository is unknown.',
  'duplicate-dispatch': 'This has already been sent to an agent.',
  'setup-failed': 'The workspace could not be set up.',
  'brief-too-long': 'The instructions for the agent are too long.',
  'host-unavailable': 'Orca did not answer.',
  unknown: 'Something went wrong.'
}

/** For each repository status: its note, and the refusals the status already tells. That there is no queue is said in place of the queue. */
const REPOSITORY_NOTES: Record<RepositoryStatus, { note: string | null; tells: readonly RefusalCode[] }> = {
  ok: { note: null, tells: [] },
  'no-queue': { note: null, tells: ['no-merge-queue'] },
  inaccessible: { note: SENTENCES['repository-inaccessible'], tells: ['repository-inaccessible'] },
  failing: { note: 'Mergify is not answering; retrying.', tells: ['unavailable', 'rate-limited', 'unexpected-response', 'unknown'] }
}

/** A departure reason fit for one line; empty when there is none. */
function shortReason(reason: string | null): string {
  return flatten(reason ?? '').slice(0, REASON_LIMIT)
}

function programSentence(code: RefusalCode, program: NonNullable<Refusal['program']>): string {
  if (code === 'cli-missing') return `The ${program} CLI was not found.`
  if (code === 'cli-not-logged-in') return `The ${program} CLI is not logged in.`
  return `The ${program} CLI did not answer as expected.`
}

export function describeRefusal({ code, detail, program }: Refusal): string {
  if (program) return programSentence(code, program)
  const said = flatten(detail ?? '')
  return said === '' ? SENTENCES[code] : `${SENTENCES[code]} ${said}`
}

export function toActionResult(result: Result<unknown>): ActionResult {
  return result.ok ? { ok: true } : { ok: false, message: describeRefusal(result.refusal) }
}

function ordinal(n: number): string {
  const teen = n % 100 >= 11 && n % 100 <= 13
  const suffix = teen ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th')
  return `${n}${suffix}`
}

function progressOf({ position, checks, estimatedMergeAt }: QueueEntry): QueueProgress {
  return { position, checks, estimatedMergeAt }
}

function hasLeft(row: TrackedPullRequest): row is LeftRow {
  return row.standing.kind === 'left'
}

/** Flat, or null when it says nothing. */
function reasonOf(reason: string | null): string | null {
  return flatten(reason ?? '') || null
}

function fixState({ target, workspaceId, workspace, at, pullRequest }: FixDispatch, stage: FixStage): FixState {
  const ref = pullRequest && { repository: targetRepository(target), number: pullRequest.number }
  return {
    stage,
    workspaceId: workspace === 'gone' ? null : workspaceId,
    at,
    pullRequest: pullRequest && ref && { key: pullRequestKey(ref), number: pullRequest.number, url: pullRequestUrl(ref), mergedAt: pullRequest.mergedAt }
  }
}

/** Nothing tells when a check last failed, nor a test that Mergify gave no id. */
function fixOffer(target: FixTarget, offered: boolean, { dispatches, lastFailureAt }: Offers): FixOffer {
  const key = fixTargetKey(target)
  const dispatch = dispatches.find((d) => d.key === key)
  if (!dispatch) return { key, canFix: offered, fix: null }
  const stage = fixStage(dispatch, target.kind === 'test' && target.testId !== null ? lastFailureAt(target.testId) : null)
  return { key, canFix: offered && mayRetry(stage), fix: fixState(dispatch, stage) }
}

/** A test that failed on a pull request. */
function testRow(repository: RepositoryRef, verdict: TestVerdict, offers: Offers): TestRow {
  const { testId, name: testName, health, impact, quarantined } = verdict
  return {
    ...fixOffer({ kind: 'test', repository, testName, testId }, offersFix(verdict), offers),
    repository: repositoryKey(repository),
    testName,
    testId,
    health,
    impact,
    quarantined,
    canQuarantine: offersQuarantine(verdict) && offers.quarantine
  }
}

function checkRows(row: LeftRow, offers: Offers): CheckRow[] {
  const { checksFailed, failedChecks } = row.standing
  const offered = offersCheckFix({ checksFailed, failedTests: row.failedTests })
  return failedChecks.map((name) => ({ ...fixOffer({ kind: 'check', pullRequest: row.ref, checkName: name }, offered, offers), name }))
}

function pullRequestRow(row: TrackedPullRequest, kind: PullRequestPhase, isFocused: boolean, offers: Offers): PullRequestRow {
  const { ref, title, branch, url, projectId, updatedAt, checks, standing, readiness } = row
  return {
    key: pullRequestKey(ref),
    number: ref.number,
    title,
    branch,
    url,
    projectId,
    isFocused,
    kind,
    readiness,
    updatedAt,
    checks,
    progress: standing.kind === 'queued' ? progressOf(standing.entry) : null,
    reason: standing.kind === 'left' ? reasonOf(standing.reason) : null,
    tests: hasLeft(row) ? (row.failedTests ?? []).map((test) => testRow(ref.repository, test, offers)) : [],
    failedChecks: hasLeft(row) ? checkRows(row, offers) : []
  }
}

function inOrder(a: PullRequestRow, b: PullRequestRow): number {
  return (
    Number(b.isFocused) - Number(a.isFocused) ||
    KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
    (a.progress?.position ?? 0) - (b.progress?.position ?? 0) ||
    a.number - b.number
  )
}

function pullRequestRows(rows: readonly TrackedPullRequest[], focused: TrackedPullRequest | undefined, offers: Offers): PullRequestRow[] {
  return rows
    .flatMap((row) => {
      const kind = phaseOf(row.state, row.standing)
      return kind ? [pullRequestRow(row, kind, row === focused, offers)] : []
    })
    .sort(inOrder)
}

function placeInLine({ entry, title, url, author }: Place, repository: RepositoryRef, own: ReadonlySet<string>): QueuePlace {
  const { number, position, estimatedMergeAt } = entry
  const key = pullRequestKey({ repository, number })
  return { key, number, title, url, author, isOwn: own.has(key), position, estimatedMergeAt }
}

function batchRow({ stage, checks, pullRequests, parts }: QueueBatch, repository: RepositoryRef): BatchRow {
  return { stage, checks, pullRequests: pullRequests.map((number) => pullRequestKey({ repository, number })), parts: parts.map((part) => batchRow(part, repository)) }
}

function problemNote(problem: Refusal): string {
  if (problem.code === 'host-unavailable') return 'Orca is not answering; retrying.'
  const sentence = describeRefusal(problem)
  const stopsFinding = problem.program === 'gh' && (problem.code === 'cli-missing' || problem.code === 'cli-not-logged-in')
  return stopsFinding ? `${sentence.slice(0, -1)}, so your pull requests cannot be found.` : sentence
}

/** Whether the status of the repository on show already tells this refusal, which is about that repository. */
function isTold({ code }: Refusal, status: RepositoryStatus | null): boolean {
  return status !== null && REPOSITORY_NOTES[status].tells.includes(code)
}

function isOf(repository: RepositoryRef | undefined, current: Shown): boolean {
  return repository != null && current != null && repositoryKey(repository) === repositoryKey(current)
}

/** Undefined until a refresh has covered the repository. */
function watchedOf({ repositories }: WatchState, current: Shown): WatchedRepository | undefined {
  return repositories.find(({ ref }) => isOf(ref, current))
}

/** Null until a refresh has covered the repository. */
function statusOf(watch: WatchState, current: Shown): RepositoryStatus | null {
  return watchedOf(watch, current)?.status ?? null
}

function rowsOf(rows: Record<string, TrackedPullRequest>, current: Shown): TrackedPullRequest[] {
  return Object.values(rows).filter(({ ref }) => isOf(ref.repository, current))
}

/** About the repository on show and about none in particular; what is wrong with another one is left out. */
function notesFor(watch: WatchState, current: Shown): string[] {
  const status = statusOf(watch, current)
  const note = status && REPOSITORY_NOTES[status].note
  const untold = watch.problems.filter((problem) => (problem.repository ? isOf(problem.repository, current) && !isTold(problem, status) : true))
  return [...new Set([...(note ? [note] : []), ...untold.map(problemNote)])]
}

/** Why there are no tests, or what is not known of them. Leaves out a problem that `notes`, or the status of the repository, already tells. */
function backlogNote(backlog: BacklogView, status: RepositoryStatus | null, notes: readonly string[]): string | null {
  if (backlog.availability !== 'available') return SENTENCES[backlog.availability]
  const problem = backlog.problem ?? backlog.quarantineProblem
  if (problem === null) return null
  if (problem.code === 'quarantine-not-in-plan') return SENTENCES[problem.code]
  const note = describeRefusal(problem)
  return isTold(problem, status) || notes.includes(note) ? null : note
}

function lastFailureIn(backlog: BacklogView | null, testId: string): number | null {
  const facts = backlog?.facts.get(testId)
  return facts === undefined || facts === 'unreadable' ? null : (facts.profile?.lastFailureAt ?? null)
}

function testsSection(backlog: BacklogView | null, status: RepositoryStatus | null, notes: readonly string[], offers: Offers): TestsSection {
  if (!backlog) return { isLoaded: false, note: null, figures: null, rows: [] }
  const { repository, availability, problem, tests } = backlog
  const offerFor = (test: TrackedTest) => fixOffer({ kind: 'test', repository, testName: test.name, testId: test.testId }, mayFix(test), offers)
  return {
    isLoaded: problem === null,
    note: backlogNote(backlog, status, notes),
    figures: problem === null && availability === 'available' ? figuresOf(backlog) : null,
    rows: tests.map((test) => trackedTestRow(backlog, test, offerFor(test)))
  }
}

/** An empty line by itself is an empty queue, which must not be claimed of one that was never read. */
function placeholderFor(status: RepositoryStatus | null, queue: QueueReading | null): RepositoryView['placeholder'] {
  if (status === 'no-queue') return 'no-queue'
  if (queue !== null) return null
  return status === null ? 'loading' : 'unreadable'
}

function isUnseen({ standing }: LeftRow): boolean {
  return !standing.seen
}

/** The queue as it was last read; empty while it has not been. */
function queueOf(watch: WatchState, repository: RepositoryRef): Pick<RepositoryView, 'line' | 'batches' | 'forming' | 'pause'> {
  const queue = watchedOf(watch, repository)?.queue ?? null
  const own = new Set(Object.keys(watch.tracking.pullRequests))
  return {
    line: (queue?.places ?? []).map((place) => placeInLine(place, repository, own)),
    batches: (queue?.batches ?? []).map((batch) => batchRow(batch, repository)),
    forming: (queue?.forming ?? []).map((batch) => ({ ...batch, pullRequests: batch.pullRequests.map((number) => pullRequestKey({ repository, number })) })),
    pause: queue?.pause ? { reason: reasonOf(queue.pause.reason) } : null
  }
}

function repositoryView({ watch, backlog, merged }: PresenterInput, { repository: current, defaultBranch, workspace }: FocusedRepository, notes: readonly string[]): RepositoryView {
  const status = statusOf(watch, current)
  const queue = watchedOf(watch, current)?.queue ?? null
  const hasQueue = status !== 'no-queue'
  const rows = rowsOf(watch.tracking.pullRequests, current)
  const held = isOf(backlog?.repository, current) ? backlog : null
  const offers: Offers = { dispatches: watch.tracking.dispatches, lastFailureAt: (testId) => lastFailureIn(held, testId), quarantine: held === null || !lacksQuarantine(held) }
  // Without a queue nothing is in it, whatever was last heard; what has left it still wants an answer.
  const pullRequests = pullRequestRows(hasQueue ? rows : rows.filter(hasLeft), pullRequestOf(workspace, rows), offers)
  return {
    name: repositoryKey(current),
    defaultBranch,
    pullRequests,
    others: hasQueue ? pullRequestRows(rowsOf(watch.others, current), undefined, offers) : [],
    ...queueOf(watch, current),
    merged: hasQueue ? merged : [],
    placeholder: placeholderFor(status, queue),
    tests: hasQueue && status !== null ? testsSection(held, status, notes, offers) : null,
    unseenDepartures: rows.filter(hasLeft).filter(isUnseen).length
  }
}

function shownOf(current: CurrentRepository): Shown {
  return current ? current.repository : current
}

/** The other repositories with a queue, or that may have one, as Mergify does not answer: they are heard of though they are not on show. */
function watchedBeside(watch: WatchState, current: Shown): WatchedSummary[] {
  // Whether the plan includes quarantine, and what is known of a test, is held of the repository on show only.
  const offers: Offers = { dispatches: watch.tracking.dispatches, lastFailureAt: () => null, quarantine: true }
  return watch.repositories
    .filter(({ ref, status }) => (status === 'ok' || status === 'failing') && !isOf(ref, current))
    .map(({ ref, status, queue }) => ({ name: repositoryKey(ref), reading: status === 'ok' ? 'latest' : queue ? 'outdated' : 'none', ...queueOf(watch, ref), pullRequests: pullRequestRows(rowsOf(watch.tracking.pullRequests, ref), undefined, offers) }))
}

function remedyFor({ means, refusal }: { means: Attempt['means']; refusal: Refusal }): string {
  switch (refusal.code) {
    case 'cli-not-logged-in':
      return 'Run `mergify auth login` in a terminal, then try again.'
    case 'cli-missing':
      return 'Install it and log in, or paste a token.'
    case 'invalid-token':
      return 'Personal tokens start with `mut_`.'
    case 'credential-rejected':
      return means === 'cli' ? 'Run `mergify auth login` in a terminal to log in again.' : 'It may have expired or been revoked. Nothing was saved.'
    default:
      return 'Nothing was saved.'
  }
}

/** The same token would be refused again; the CLI may have another one by the next try. */
function canRetry({ means, refusal }: { means: Attempt['means']; refusal: Refusal }): boolean {
  return means === 'cli' || !['invalid-token', 'credential-rejected'].includes(refusal.code)
}

function failureOf(stopped: { means: Attempt['means']; refusal: Refusal }): ConnectFailure {
  return { title: describeRefusal(stopped.refusal), remedy: remedyFor(stopped), canRetry: canRetry(stopped) }
}

function attemptOf({ means, step, refusal }: Attempt): ConnectAttempt {
  return { means, step, failure: refusal && failureOf({ means, refusal }) }
}

export function present(input: PresenterInput): Snapshot {
  const { watch, connection, settings, current } = input
  const shown = shownOf(current)
  const notes = notesFor(watch, shown)
  if (!watch.connected) return { status: 'disconnected', notes, attempt: connection.attempt && attemptOf(connection.attempt) }
  const repository = current ? repositoryView(input, current, notes) : current === null ? 'none' : 'unknown'
  return { status: 'connected', notes, login: connection.login, watching: watchedBeside(watch, shown), settings, repository }
}

/** Names the repositories unless all of them are the focused one, so that it is clear where to look. */
function departuresText(departed: readonly LeftRow[], current: Shown): string {
  const names = departed.every(({ ref }) => isOf(ref.repository, current)) ? [] : [...new Set(departed.map(({ ref }) => ref.repository.name))]
  const [first, ...others] = departed
  if (first && others.length === 0) {
    const said = `#${first.ref.number} left the queue`
    return cut(names.join(), STATUS_TEXT_LIMIT - said.length) + said
  }
  const said = `${departed.length} left the queue`
  return cut(names.length === 0 ? said : `${said}: ${names.join(', ')}`, STATUS_TEXT_LIMIT)
}

function queueText(watch: WatchState, current: Shown): string {
  const status = statusOf(watch, current)
  if (current === null || status === 'no-queue') return 'No queue'
  const queued = rowsOf(watch.tracking.pullRequests, current).flatMap(({ standing }) => (standing.kind === 'queued' ? [standing.entry] : []))
  const [head] = queued.sort((a, b) => a.position - b.position)
  if (head) return `Queue ${queued.length} · #${head.number} ${ordinal(head.position)}`
  return status === 'ok' ? 'Queue 0' : 'Mergify'
}

export function presentStatusBar({ watch, current }: Pick<PresenterInput, 'watch' | 'current'>): StatusBarModel {
  if (!watch.connected) return { text: 'Not connected', tone: 'neutral', tooltip: 'Mergify: open the panel to connect' }
  const departed = Object.values(watch.tracking.pullRequests).filter(hasLeft).filter(isUnseen)
  if (departed.length > 0) return { text: departuresText(departed, shownOf(current)), tone: 'danger', tooltip: TOOLTIP_REFRESH }
  return { text: queueText(watch, shownOf(current)), tone: 'neutral', tooltip: TOOLTIP_REFRESH }
}

export function presentNotice(notice: Notice): { title: string; body?: string } {
  switch (notice.kind) {
    case 'merged':
      return { title: `#${notice.pullRequest.number} merged`, body: `${repositoryKey(notice.pullRequest.repository)} · ${notice.branch}` }
    case 'left': {
      const title = `#${notice.pullRequest.number} left the merge queue`
      const body = shortReason(notice.reason)
      return body === '' ? { title } : { title, body }
    }
    case 'cancelled':
      return { title: `Queue request for #${notice.pullRequest.number} was cancelled`, body: 'Queue it again if it should still merge.' }
    case 'command': {
      const { command, result } = notice
      if (!result.ok) return { title: `Could not ${command}`, body: describeRefusal(result.refusal) }
      const done = command === 'queue' ? 'Queue requested for' : 'Dequeued'
      return { title: `${done} #${result.value.number}` }
    }
    case 'disconnected':
      return { title: 'Disconnected from Mergify', body: describeRefusal(notice.refusal) }
    case 'disconnect-refused':
      return { title: 'Could not disconnect', body: describeRefusal(notice.refusal) }
  }
}
