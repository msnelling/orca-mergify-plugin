import { BACKLOG_LIMIT, type Notice, type Refusal, type RefusalCode, type Result, type StatusBarModel, type TrackedPullRequest } from '../application/ports.ts'
import type { BacklogView } from '../application/test-backlog.ts'
import type { RepositoryStatus, WatchState } from '../application/watch-queue.ts'
import { type FixDispatch, type FixTarget, fixTargetKey } from '../domain/fix-dispatch.ts'
import { isReadyToQueue, pullRequestKey, type QueueEntry, type QueueStanding, type RepositoryRef, repositoryKey } from '../domain/queue.ts'
import { offersFix, offersQuarantine, type RowContext, type TestAvailability, type TestVerdict } from '../domain/test-health.ts'
import type { ActionResult, CheckRow, FixState, QueueRow, ReadyRow, Snapshot, TestRow, TestsSection } from './protocol.ts'

export type PresenterInput = { watch: WatchState; backlog: BacklogView | null; now: number }

type Left = Extract<QueueStanding, { kind: 'left' }>
type ShownStanding = Exclude<QueueStanding, { kind: 'not-queued' | 'merged' }>
type ShownRow = TrackedPullRequest & { standing: ShownStanding }
type LeftRow = TrackedPullRequest & { standing: Left }

/** What the rows that can be acted on share. */
type Offers = {
  dispatches: readonly FixDispatch[]
  /** The key of the repository whose plan is known not to include quarantine. */
  noQuarantine: string | null
}

const REASON_LIMIT = 120
const TOOLTIP_REFRESH = 'Mergify: press to refresh'
const TRUNCATED_NOTE = `Showing the first ${BACKLOG_LIMIT} tests.`
const KIND_ORDER: Record<ShownStanding['kind'], number> = { queued: 0, requested: 1, left: 2 }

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

/** The command line tools a refusal can come from; theirs carry the tool's name as the detail. */
const PROGRAMS = new Set(['gh', 'mergify'])

const AVAILABILITY_NOTES: Record<Exclude<TestAvailability, 'available'>, string> = {
  'quarantine-not-in-plan': SENTENCES['quarantine-not-in-plan'],
  'not-set-up': SENTENCES['test-engine-not-set-up'],
  'branch-not-tracked': SENTENCES['branch-not-tracked']
}

/** For each repository status that has a note: the note, and the refusals it already tells. */
const REPOSITORY_NOTES: Record<Exclude<RepositoryStatus, 'ok'>, { note: (key: string) => string; tells: readonly RefusalCode[] }> = {
  'no-queue': { note: (key) => `${key} has no Mergify queue.`, tells: ['no-merge-queue'] },
  inaccessible: { note: (key) => `${key} is not accessible with this token.`, tells: ['repository-inaccessible'] },
  failing: { note: (key) => `Mergify is not answering for ${key}; retrying.`, tells: ['unavailable', 'rate-limited', 'unexpected-response', 'unknown'] }
}

function flatten(text: string): string {
  return text.replaceAll('`', '').replace(/\s+/g, ' ').trim()
}

/** A departure reason fit for one line; empty when there is none. */
function shortReason(reason: string | null): string {
  return flatten(reason ?? '').slice(0, REASON_LIMIT)
}

function programOf({ detail }: Refusal): string | null {
  return detail !== null && PROGRAMS.has(detail) ? detail : null
}

function programSentence(code: RefusalCode, program: string): string {
  if (code === 'cli-missing') return `The ${program} CLI was not found.`
  if (code === 'cli-not-logged-in') return `The ${program} CLI is not logged in.`
  return `The ${program} CLI did not answer as expected.`
}

export function describeRefusal(refusal: Refusal): string {
  const program = programOf(refusal)
  if (program !== null) return programSentence(refusal.code, program)
  const detail = flatten(refusal.detail ?? '')
  return detail === '' ? SENTENCES[refusal.code] : `${SENTENCES[refusal.code]} ${detail}`
}

export function toActionResult(result: Result<unknown>): ActionResult {
  return result.ok ? { ok: true } : { ok: false, message: describeRefusal(result.refusal) }
}

function ordinal(n: number): string {
  const teen = n % 100 >= 11 && n % 100 <= 13
  const suffix = teen ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th')
  return `${n}${suffix}`
}

function queuedSummary({ position, ahead, checks, estimatedMergeAt }: QueueEntry, now: number): string {
  const parts = [ordinal(position)]
  if (checks) parts.push(`CI ${checks.passed}/${checks.total}`)
  else if (ahead !== null) parts.push(`waiting for #${ahead}`)
  if (estimatedMergeAt !== null && estimatedMergeAt > now) parts.push(`~${Math.ceil((estimatedMergeAt - now) / 60_000)} min`)
  return parts.join(' · ')
}

function summaryOf(standing: ShownStanding, now: number): string {
  switch (standing.kind) {
    case 'queued':
      return queuedSummary(standing.entry, now)
    case 'requested':
      return 'Queue requested'
    case 'left': {
      const reason = shortReason(standing.reason)
      return reason === '' ? 'Left queue' : `Left queue: ${reason}`
    }
  }
}

function isShown(row: TrackedPullRequest): row is ShownRow {
  return row.standing.kind !== 'not-queued' && row.standing.kind !== 'merged'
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
  return { key, canFix: offered && !dispatch, fix: dispatch ? { key, workspaceId: dispatch.workspaceId, agentStarted: dispatch.agentStarted } : null }
}

function testRow(repository: RepositoryRef, verdict: TestVerdict, context: RowContext, offers: Offers): TestRow {
  const { testId, name: testName, health, impact, quarantined } = verdict
  const repositoryName = repositoryKey(repository)
  return {
    ...fixOffer({ kind: 'test', repository, testName, testId }, offersFix(verdict, context), offers),
    repository: repositoryName,
    testName,
    testId,
    verdict: impact ? `${health} · ${impact} impact` : health,
    quarantined,
    canQuarantine: offersQuarantine(verdict) && offers.noQuarantine !== repositoryName
  }
}

/** A check is offered a fix only when its failure has no named tests to offer one instead. */
function checkRows(row: LeftRow, offers: Offers): CheckRow[] {
  const offered = row.standing.code === 'CHECKS_FAILED' && row.failedTests.length === 0
  return row.standing.failedChecks.map((name) => ({ ...fixOffer({ kind: 'check', pullRequest: row.ref, checkName: name }, offered, offers), name }))
}

function queueRow(row: ShownRow, offers: Offers, now: number): QueueRow {
  const { ref, branch, url, projectId, standing } = row
  return {
    key: pullRequestKey(ref),
    number: ref.number,
    branch,
    url,
    projectId,
    kind: standing.kind,
    summary: summaryOf(standing, now),
    canDequeue: standing.kind === 'queued',
    canRequeue: standing.kind === 'left',
    tests: hasLeft(row) ? row.failedTests.map((test) => testRow(ref.repository, test, 'failed-pull-request', offers)) : [],
    checks: hasLeft(row) ? checkRows(row, offers) : []
  }
}

function readyRows(rows: TrackedPullRequest[]): ReadyRow[] {
  return rows
    .filter((row) => isReadyToQueue(row.state, row.standing))
    .sort((a, b) => a.ref.number - b.ref.number)
    .map(({ ref, branch }) => ({ key: pullRequestKey(ref), number: ref.number, branch }))
}

function problemNote(problem: Refusal): string {
  if (problem.code === 'host-unavailable') return 'Orca is not answering; retrying.'
  const sentence = describeRefusal(problem)
  const stopsMatching = programOf(problem) === 'gh' && (problem.code === 'cli-missing' || problem.code === 'cli-not-logged-in')
  return stopsMatching ? `${sentence.slice(0, -1)}, so pull requests cannot be matched to workspaces.` : sentence
}

/** Whether the notes of repositories in these statuses already tell this problem. */
function isTold(problem: Refusal, statuses: readonly RepositoryStatus[]): boolean {
  // A command line tool's refusal is never one a repository note tells, whatever its code.
  return programOf(problem) === null && statuses.some((status) => status !== 'ok' && REPOSITORY_NOTES[status].tells.includes(problem.code))
}

function notesFor({ repositories, problems }: WatchState): string[] {
  const notes = repositories.flatMap(({ ref, status }) => (status === 'ok' ? [] : [REPOSITORY_NOTES[status].note(repositoryKey(ref))]))
  const statuses = repositories.map(({ status }) => status)
  const untold = problems.filter((problem) => !isTold(problem, statuses))
  return [...new Set([...notes, ...untold.map(problemNote)])]
}

function backlogNote({ repository, availability, truncated, problem }: BacklogView, repositories: WatchState['repositories']): string | null {
  if (availability !== 'available') return AVAILABILITY_NOTES[availability]
  if (problem) {
    const key = repositoryKey(repository)
    const ownStatuses = repositories.filter(({ ref }) => repositoryKey(ref) === key).map(({ status }) => status)
    return isTold(problem, ownStatuses) ? null : describeRefusal(problem)
  }
  return truncated ? TRUNCATED_NOTE : null
}

function testsSection(watch: WatchState, backlog: BacklogView | null, offers: Offers): TestsSection {
  const repositories = watch.repositories.map(({ ref }) => repositoryKey(ref))
  if (!backlog) return { repositories, selected: null, note: null, rows: [] }
  return {
    repositories,
    selected: repositoryKey(backlog.repository),
    note: backlogNote(backlog, watch.repositories),
    rows: backlog.availability === 'available' ? backlog.tests.map((test) => testRow(backlog.repository, test, 'backlog', offers)) : []
  }
}

function unseenDeparturesOf(rows: TrackedPullRequest[]): LeftRow[] {
  return rows.filter(hasLeft).filter(({ standing }) => !standing.seen)
}

export function present({ watch, backlog, now }: PresenterInput): Snapshot {
  if (!watch.connected) return { status: 'disconnected' }
  const rows = Object.values(watch.tracking.pullRequests)
  const offers: Offers = {
    dispatches: watch.tracking.dispatches,
    noQuarantine: backlog?.availability === 'quarantine-not-in-plan' ? repositoryKey(backlog.repository) : null
  }
  return {
    status: 'connected',
    queue: inQueueOrder(rows).map((row) => queueRow(row, offers, now)),
    ready: readyRows(rows),
    notes: notesFor(watch),
    unseenDepartures: unseenDeparturesOf(rows).length,
    tests: testsSection(watch, backlog, offers)
  }
}

export function presentStatusBar({ watch }: PresenterInput): StatusBarModel {
  if (!watch.connected) return { text: 'Not connected', tone: 'neutral', tooltip: 'Mergify: open the panel to connect' }
  const rows = Object.values(watch.tracking.pullRequests)
  const [departed, ...others] = unseenDeparturesOf(rows)
  if (departed) {
    const subject = others.length === 0 ? `#${departed.ref.number}` : `${others.length + 1}`
    return { text: `${subject} left the queue`, tone: 'danger', tooltip: TOOLTIP_REFRESH }
  }
  const queued = inQueueOrder(rows).filter(({ standing }) => standing.kind === 'queued')
  const [head] = queued
  const headText = head ? ` · #${head.ref.number} ${ordinal(positionOf(head))}` : ''
  return { text: `Queue ${queued.length}${headText}`, tone: 'neutral', tooltip: TOOLTIP_REFRESH }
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
    case 'disconnect-refused':
      return { title: 'Could not disconnect', body: describeRefusal(notice.refusal) }
  }
}
