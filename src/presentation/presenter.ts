import type { ConnectAttempt as Attempt, ConnectionState } from '../application/connection.ts'
import type { CurrentRepository } from '../application/current-repository.ts'
import {
  type LocatedRepository,
  type Notice,
  type Refusal,
  type RefusalCode,
  type Result,
  STATUS_TEXT_LIMIT,
  type StatusBarModel,
  type TrackedPullRequest
} from '../application/ports.ts'
import type { PluginSettings } from '../application/settings.ts'
import type { BacklogView } from '../application/test-backlog.ts'
import type { RepositoryStatus, WatchState } from '../application/watch-queue.ts'
import { type FixDispatch, type FixTarget, fixTargetKey } from '../domain/fix-dispatch.ts'
import { hasStay, isReadyToQueue, pullRequestKey, type QueueEntry, type QueueStanding, type QueueStay, type RepositoryRef, repositoryKey } from '../domain/queue.ts'
import { offersCheckFix, offersFix, offersQuarantine, type RowContext, type TestVerdict } from '../domain/test-health.ts'
import type { ActionResult, CheckRow, ConnectAttempt, ConnectFailure, FixState, QueueProgress, QueueRow, ReadyRow, RepositoryView, Snapshot, TestRow, TestsSection } from './protocol.ts'

export type PresenterInput = { watch: WatchState; connection: ConnectionState; settings: PluginSettings; current: CurrentRepository; backlog: BacklogView | null }

/** The repository on show: null when there is none, undefined while that is not known. */
type Shown = RepositoryRef | null | undefined
type Left = Extract<QueueStanding, { kind: 'left' }>
type ShownRow = TrackedPullRequest & { standing: QueueStay }
type LeftRow = TrackedPullRequest & { standing: Left }

/** What the rows that can be acted on share. */
type Offers = {
  dispatches: readonly FixDispatch[]
  /** False when the plan of the repository on show is known not to include it. */
  quarantine: boolean
}

const REASON_LIMIT = 120
const TOOLTIP_REFRESH = 'Mergify: press to refresh'
const TRUNCATED_NOTE = 'Not all tests are shown.'
const NO_TESTS_NOTE = 'None found.'
const KIND_ORDER: Record<QueueStay['kind'], number> = { queued: 0, requested: 1, left: 2 }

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
  'pull-request-not-found': 'Mergify cannot find this pull request.',
  'command-restricted': 'Mergify does not allow you to run this command here.',
  'write-role-required': 'This needs write access to the repository.',
  'configuration-invalid': 'The Mergify configuration of this repository is invalid.',
  'quarantine-not-in-plan': "Test Engine quarantine is not part of this organisation's Mergify plan.",
  'test-engine-not-set-up': 'Test Engine is not set up for this repository.',
  'branch-not-tracked': "Mergify does not track tests on this repository's default branch.",
  'already-quarantined': 'This test is already quarantined.',
  'ambiguous-test-name': 'More than one test has this name.',
  'rate-limited': 'Mergify is limiting requests; try again shortly.',
  unavailable: 'Mergify is not answering.',
  'unexpected-response': 'Mergify answered in a way the plugin does not understand.',
  'no-pull-request': 'No pull request was found for this.',
  'no-workspace': 'No workspace is focused.',
  'no-project': 'No local project holds this repository.',
  'no-default-branch': 'The default branch of this repository is unknown.',
  'duplicate-dispatch': 'An agent is already working on this.',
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

function flatten(text: string): string {
  return text.replaceAll('`', '').replace(/\s+/g, ' ').trim()
}

/** Says that it was cut when it was. */
function cut(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`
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

function isShown(row: TrackedPullRequest): row is ShownRow {
  return hasStay(row.standing)
}

function hasLeft(row: TrackedPullRequest): row is LeftRow {
  return row.standing.kind === 'left'
}

function positionOf({ standing }: ShownRow): number {
  return standing.kind === 'queued' ? standing.entry.position : 0
}

/** Queued rows by position, then the requested ones, then those that left. */
function inQueueOrder(rows: TrackedPullRequest[]): ShownRow[] {
  return rows
    .filter(isShown)
    .sort((a, b) => KIND_ORDER[a.standing.kind] - KIND_ORDER[b.standing.kind] || positionOf(a) - positionOf(b) || a.ref.number - b.ref.number)
}

function fixOffer(target: FixTarget, offered: boolean, { dispatches }: Offers): { key: string; canFix: boolean; fix: FixState } {
  const key = fixTargetKey(target)
  const dispatch = dispatches.find((d) => d.key === key)
  return { key, canFix: offered && !dispatch, fix: dispatch ? { workspaceId: dispatch.workspaceId, agentStarted: dispatch.agentStarted } : null }
}

function testRow(repository: RepositoryRef, verdict: TestVerdict, context: RowContext, offers: Offers): TestRow {
  const { testId, name: testName, health, impact, quarantined } = verdict
  return {
    ...fixOffer({ kind: 'test', repository, testName, testId }, offersFix(verdict, context), offers),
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

function queueRow(row: ShownRow, offers: Offers): QueueRow {
  const { ref, branch, url, projectId, standing } = row
  return {
    key: pullRequestKey(ref),
    number: ref.number,
    branch,
    url,
    projectId,
    kind: standing.kind,
    progress: standing.kind === 'queued' ? progressOf(standing.entry) : null,
    reason: standing.kind === 'left' ? flatten(standing.reason ?? '') || null : null,
    tests: hasLeft(row) ? (row.failedTests ?? []).map((test) => testRow(ref.repository, test, 'failed-pull-request', offers)) : [],
    checks: hasLeft(row) ? checkRows(row, offers) : []
  }
}

function readyRows(rows: TrackedPullRequest[]): ReadyRow[] {
  return rows
    .filter((row) => isReadyToQueue(row.state, row.standing))
    .sort((a, b) => a.ref.number - b.ref.number)
    .map(({ ref, branch, url }) => ({ key: pullRequestKey(ref), number: ref.number, branch, url }))
}

function problemNote(problem: Refusal): string {
  if (problem.code === 'host-unavailable') return 'Orca is not answering; retrying.'
  const sentence = describeRefusal(problem)
  const stopsMatching = problem.program === 'gh' && (problem.code === 'cli-missing' || problem.code === 'cli-not-logged-in')
  return stopsMatching ? `${sentence.slice(0, -1)}, so pull requests cannot be matched to workspaces.` : sentence
}

/** Whether the status of the repository on show already tells this refusal, which is about that repository. */
function isTold({ code }: Refusal, status: RepositoryStatus | null): boolean {
  return status !== null && REPOSITORY_NOTES[status].tells.includes(code)
}

function isOf(repository: RepositoryRef | undefined, current: Shown): boolean {
  return repository != null && current != null && repositoryKey(repository) === repositoryKey(current)
}

/** Null until a refresh has covered the repository. */
function statusOf({ repositories }: WatchState, current: Shown): RepositoryStatus | null {
  return repositories.find(({ ref }) => isOf(ref, current))?.status ?? null
}

function rowsOf({ tracking }: WatchState, current: Shown): TrackedPullRequest[] {
  return Object.values(tracking.pullRequests).filter(({ ref }) => isOf(ref.repository, current))
}

/** About the repository on show and about none in particular; what is wrong with another one is left out. */
function notesFor(watch: WatchState, current: Shown): string[] {
  const status = statusOf(watch, current)
  const note = status && REPOSITORY_NOTES[status].note
  const untold = watch.problems.filter((problem) => (problem.repository ? isOf(problem.repository, current) && !isTold(problem, status) : true))
  return [...new Set([...(note ? [note] : []), ...untold.map(problemNote)])]
}

/** Leaves out a problem that `notes`, or the status of the repository, already tells. */
function backlogNote({ availability, tests, truncated, problem }: BacklogView, status: RepositoryStatus | null, notes: readonly string[]): string | null {
  if (availability !== 'available') return SENTENCES[availability]
  if (problem) {
    const note = describeRefusal(problem)
    return isTold(problem, status) || notes.includes(note) ? null : note
  }
  if (tests.length === 0) return NO_TESTS_NOTE
  return truncated ? TRUNCATED_NOTE : null
}

function testsSection(backlog: BacklogView | null, status: RepositoryStatus | null, notes: readonly string[], offers: Offers): TestsSection {
  if (!backlog) return { note: null, rows: [] }
  return {
    note: backlogNote(backlog, status, notes),
    rows: backlog.tests.map((test) => testRow(backlog.repository, test, 'backlog', offers))
  }
}

/** Nothing is claimed of a queue that could not be read: the notes say why. */
function placeholderFor(status: RepositoryStatus | null, hasRows: boolean, notes: readonly string[]): RepositoryView['placeholder'] {
  if (status === 'no-queue') return 'no-queue'
  if (hasRows) return null
  if (status === null) return notes.length === 0 ? 'loading' : null
  return status === 'ok' ? 'nothing' : null
}

function isUnseen({ standing }: LeftRow): boolean {
  return !standing.seen
}

function repositoryView({ watch, backlog }: PresenterInput, { repository: current, defaultBranch }: LocatedRepository, notes: readonly string[]): RepositoryView {
  const status = statusOf(watch, current)
  const hasQueue = status !== 'no-queue'
  const rows = rowsOf(watch, current)
  const held = isOf(backlog?.repository, current) ? backlog : null
  const offers: Offers = { dispatches: watch.tracking.dispatches, quarantine: held?.availability !== 'quarantine-not-in-plan' }
  // Without a queue nothing is in it, whatever was last heard; what has left it still wants an answer.
  const queue = inQueueOrder(hasQueue ? rows : rows.filter(hasLeft)).map((row) => queueRow(row, offers))
  const ready = hasQueue ? readyRows(rows) : []
  return {
    name: repositoryKey(current),
    defaultBranch,
    queue,
    ready,
    placeholder: placeholderFor(status, queue.length + ready.length > 0, notes),
    tests: hasQueue && status !== null ? testsSection(held, status, notes, offers) : null,
    unseenDepartures: rows.filter(hasLeft).filter(isUnseen).length
  }
}

function shownOf(current: CurrentRepository): Shown {
  return current ? current.repository : current
}

/** The other repositories with a queue, which are heard of though they are not on show. */
function watchedBeside({ repositories }: WatchState, current: Shown): string[] {
  return repositories.filter(({ ref, status }) => status === 'ok' && !isOf(ref, current)).map(({ ref }) => repositoryKey(ref))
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
  const queued = inQueueOrder(rowsOf(watch, current)).filter(({ standing }) => standing.kind === 'queued')
  const [head] = queued
  if (head) return `Queue ${queued.length} · #${head.ref.number} ${ordinal(positionOf(head))}`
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
