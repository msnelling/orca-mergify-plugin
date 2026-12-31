/// <reference lib="es2024.string" />
import {
  BACKLOG_LIMIT,
  type MergeQueue,
  ok,
  type QueueReading,
  type UnqueuedPullRequests,
  type RefusalCode,
  refuse,
  type Result,
  type TestHealth,
  type TokenVerifier
} from '../application/ports.ts'
import { type BatchStage, type DepartureEvent, type PullRequestRef, type QueueBatch, type QueueMerge, type QueuePlace, type RepositoryRef, pullRequestUrl } from '../domain/queue.ts'
import { type FailureSample, type Health, type Impact, mergeVerdicts, type TestVerdict } from '../domain/test-health.ts'
import type { HealthChange, TestFacts, TestFailure, TestProfile } from '../domain/test-facts.ts'
import type { Quarantine, TestReading } from '../domain/tracked-test.ts'
import { arrayOf, type Guard, isBoolean, isHealth, isImpact, isNumber, isObject, isString, nullable, oneOf, optional, parseJson, shape } from './guards.ts'

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; redirect: 'error'; signal?: AbortSignal }
) => Promise<{ status: number; headers: { get(name: string): string | null }; text(): Promise<string> }>

const BASE_URL = 'https://api.mergify.com/v1'
const API_VERSION = '2026-12-14'
const TIMEOUT_MS = 20_000
const DETAIL_LIMIT = 200
const LOG_PAGE_LIMIT = 5
const UNQUEUED_PAGE_LIMIT = 3
const SEARCH_PAGE_ROWS = 100
const SEARCH_PAGE_SIZE = { per_page: String(SEARCH_PAGE_ROWS) }
const BACKLOG_PAGE_LIMIT = BACKLOG_LIMIT / SEARCH_PAGE_ROWS
/** Servers and proxies refuse a URL that is too long, and each name of a verdict search lengthens it. */
const URL_LIMIT = 6000
/** Far past what a batch's tests can fill: it only ends a chain of next links that would not end. */
const VERDICT_PAGE_LIMIT = 20
const FAILED_TEST_LIMIT = 50
/** On `/ci/` paths a 404 that names no cause means the repository sends Test Engine nothing. */
const TEST_ENGINE = { notFound: 'test-engine-not-set-up' } as const

const REFUSAL_BY_ERROR_CODE = new Map<unknown, RefusalCode>([
  ['PULL_REQUEST_ALREADY_QUEUED', 'already-queued'],
  ['PULL_REQUEST_QUEUE_REQUESTED', 'queue-requested'],
  ['PULL_REQUEST_LEAVING_QUEUE', 'leaving-queue'],
  ['PULL_REQUEST_NOT_QUEUEABLE', 'not-queueable'],
  ['PULL_REQUEST_NOT_QUEUED', 'not-queued'],
  ['PULL_REQUEST_NOT_FOUND', 'pull-request-not-found'],
  ['MERGE_QUEUE_DISABLED', 'no-merge-queue'],
  ['COMMAND_RESTRICTED', 'command-restricted'],
  ['REPOSITORY_WRITE_ROLE_REQUIRED', 'write-role-required'],
  ['REPOSITORY_READ_ROLE_REQUIRED', 'repository-inaccessible'],
  ['CONFIGURATION_INVALID', 'configuration-invalid'],
  ['SUBSCRIPTION_FEATURE_REQUIRED', 'quarantine-not-in-plan'],
  ['TEST_BRANCH_NOT_TRACKED', 'branch-not-tracked'],
  ['TEST_RESULTS_INGESTION_NOT_ENABLED', 'test-engine-not-set-up'],
  ['FLAKY_DETECTION_NOT_CONFIGURED', 'test-engine-not-set-up'],
  ['TEST_STATE_OVERLAP', 'already-quarantined'],
  ['TEST_ALREADY_QUARANTINED', 'already-quarantined'],
  ['TEST_NAME_GOES_BY_TOO_MANY_TESTS', 'ambiguous-test-name']
])

type RequestOptions = { query?: Record<string, string | readonly string[]>; body?: unknown }
/** `notFound` is what a 404 means on this endpoint, when it is not that the repository cannot be seen. */
type EndpointOptions = RequestOptions & { notFound?: RefusalCode }
type Reply = { status: number; json: unknown; link: string | null; retryAfterMs: number | undefined }

const isUser = shape<{ login: string }>({ login: isString })
const succeeded = (reply: Reply) => reply.status >= 200 && reply.status < 300
/** Mergify answers both for a refused credential and for a missing permission. */
const deniesAccess = (reply: Reply) => reply.status === 401 || reply.status === 403

// The wire shapes, down to the fields that are read.
type WireAuthor = { login: string }
type WireQueued = { number: number; title?: string; url?: string; author?: WireAuthor | null; estimated_merge_at?: string | null }
type WireBatch = {
  status?: { code: string }
  sub_batches?: WireBatch[] | null
  estimated_merge_at: string | null
  checks_summary: { passed: number; total: number; failed?: number }
  pull_requests: WireQueued[]
}
type WireForming = { pull_request_numbers: number[]; target_size: number; batch_max_start_at?: string | null }
type WireStatus = { batches: WireBatch[]; forming_batches?: WireForming[]; waiting_pull_requests: WireQueued[]; pause?: { paused: boolean; reason?: string | null } | null }
/** One merge commit, which may hold a whole batch. */
type WireMergeCommit = {
  merged_at: string
  origin?: string
  pull_requests: { number: number; title?: string | null; html_url?: string | null; author?: WireAuthor | null }[]
}
type WireJournal = { commits: WireMergeCommit[] }
type WireLeaveEvent = {
  received_at: string
  pull_request: number | null
  metadata: {
    reason: string
    merged: boolean
    dequeue_code: string
    batch_id: string | null
    unsuccessful_checks: { name: string }[]
  }
}
type WireUnqueued = { pull_requests: { number: number; state: 'ready' | 'waiting_for_conditions' }[] }
type WireLogs = { events: WireLeaveEvent[] }
/** One row per test, pipeline and job. */
type WireTest = {
  test_id: string
  test_name: string
  state: string | null
  health_status: Health
  failed_executions_impact: Impact | null
}
type WireSearch = { tests: WireTest[] }
type WireReading = WireTest & { pipeline_name: string; job_name: string; health_status_started_at: string | null }
type WireReadings = { tests: WireReading[] }
/** Null for a branch, pipeline or job means every one. */
type WireQuarantine = {
  id: string
  test_id: string
  test_name: string
  health_status: Health | null
  source: string
  reason: string
  created_at: string
  unquarantine_when_healthy: boolean
  branch_name: string | null
  pipeline_name: string | null
  job_name: string | null
}
type WireQuarantines = { test_states: WireQuarantine[] }
type WireProfile = {
  failure_ratio: number
  success_ratio: number
  last_failure_at: string | null
  last_success_at: string | null
  test_filepath: string | null
  test_function_name: string | null
  test_framework: string | null
  test_framework_version: string | null
  test_programming_language: string | null
}
type WireTransitions = { transitions: { at: string; health_status: Health; exception_type: string | null; pull_request: { number: number; title: string } | null }[] }
type WireTestFailures = { failures: { exception_type: string; exception_message: string; failure_count: number; last_failure_at: string }[] }
type WireFailureFirst = { failed_jobs: { failing_tests: string[] }[] }
type WireFailure = { exception_type: string; exception_message: string; failure_count: number }
type WireFailures = { failures: WireFailure[] }

const isTimestamp = (value: unknown): value is string => isString(value) && !Number.isNaN(Date.parse(value))
const isAuthor = shape<WireAuthor>({ login: isString })
const isQueued = shape<WireQueued>({
  number: isNumber,
  title: optional(isString),
  url: optional(isString),
  author: optional(nullable(isAuthor)),
  estimated_merge_at: optional(nullable(isTimestamp))
})

const isBatch: Guard<WireBatch> = shape<WireBatch>({
  status: optional(shape<{ code: string }>({ code: isString })),
  // A split batch holds batches. Wrapped, as the guard is not there yet when this is read.
  sub_batches: optional(nullable(arrayOf((value): value is WireBatch => isBatch(value)))),
  estimated_merge_at: nullable(isTimestamp),
  checks_summary: shape<WireBatch['checks_summary']>({ passed: isNumber, total: isNumber, failed: optional(isNumber) }),
  pull_requests: arrayOf(isQueued)
})

const isStatus = shape<WireStatus>({
  batches: arrayOf(isBatch),
  forming_batches: optional(
    arrayOf(shape<WireForming>({ pull_request_numbers: arrayOf(isNumber), target_size: isNumber, batch_max_start_at: optional(nullable(isTimestamp)) }))
  ),
  waiting_pull_requests: arrayOf(isQueued),
  pause: optional(nullable(shape<NonNullable<WireStatus['pause']>>({ paused: isBoolean, reason: optional(nullable(isString)) })))
})

const isJournal = shape<WireJournal>({
  commits: arrayOf(
    shape<WireMergeCommit>({
      merged_at: isTimestamp,
      origin: optional(isString),
      pull_requests: arrayOf(
        shape<WireMergeCommit['pull_requests'][number]>({
          number: isNumber,
          title: optional(nullable(isString)),
          html_url: optional(nullable(isString)),
          author: optional(nullable(isAuthor))
        })
      )
    })
  )
})

const isUnqueued = shape<WireUnqueued>({
  pull_requests: arrayOf(shape<WireUnqueued['pull_requests'][number]>({ number: isNumber, state: oneOf<'ready' | 'waiting_for_conditions'>({ ready: true, waiting_for_conditions: true }) }))
})

const isLeaveEvent = shape<WireLeaveEvent>({
  received_at: isTimestamp,
  pull_request: nullable(isNumber),
  metadata: shape<WireLeaveEvent['metadata']>({
    reason: isString,
    merged: isBoolean,
    dequeue_code: isString,
    batch_id: nullable(isString),
    unsuccessful_checks: arrayOf(shape<{ name: string }>({ name: isString }))
  })
})

const isLogs = shape<WireLogs>({ events: arrayOf(isLeaveEvent) })

const testFields = {
  test_id: isString,
  test_name: isString,
  state: nullable(isString),
  health_status: isHealth,
  failed_executions_impact: nullable(isImpact)
}
const isTest = shape<WireTest>(testFields)
const isReading = shape<WireReading>({ ...testFields, pipeline_name: isString, job_name: isString, health_status_started_at: nullable(isTimestamp) })
const isReadings = shape<WireReadings>({ tests: arrayOf(isReading) })

const isQuarantine = shape<WireQuarantine>({
  id: isString,
  test_id: isString,
  test_name: isString,
  health_status: nullable(isHealth),
  source: isString,
  reason: isString,
  created_at: isTimestamp,
  unquarantine_when_healthy: isBoolean,
  branch_name: nullable(isString),
  pipeline_name: nullable(isString),
  job_name: nullable(isString)
})
const isQuarantines = shape<WireQuarantines>({ test_states: arrayOf(isQuarantine) })

const isProfile = shape<WireProfile>({
  failure_ratio: isNumber,
  success_ratio: isNumber,
  last_failure_at: nullable(isTimestamp),
  last_success_at: nullable(isTimestamp),
  test_filepath: nullable(isString),
  test_function_name: nullable(isString),
  test_framework: nullable(isString),
  test_framework_version: nullable(isString),
  test_programming_language: nullable(isString)
})

const isTransitions = shape<WireTransitions>({
  transitions: arrayOf(
    shape<WireTransitions['transitions'][number]>({
      at: isTimestamp,
      health_status: isHealth,
      exception_type: nullable(isString),
      pull_request: nullable(shape<{ number: number; title: string }>({ number: isNumber, title: isString }))
    })
  )
})

const isTestFailures = shape<WireTestFailures>({
  failures: arrayOf(
    shape<WireTestFailures['failures'][number]>({ exception_type: isString, exception_message: isString, failure_count: isNumber, last_failure_at: isTimestamp })
  )
})

const isStat = shape<{ value: number }>({ value: isNumber })

const isSearch = shape<WireSearch>({ tests: arrayOf(isTest) })

const isFailureFirst = shape<WireFailureFirst>({
  failed_jobs: arrayOf(shape<WireFailureFirst['failed_jobs'][number]>({ failing_tests: arrayOf(isString) }))
})

const isFailures = shape<WireFailures>({
  failures: arrayOf(shape<WireFailure>({ exception_type: isString, exception_message: isString, failure_count: isNumber }))
})

const toVerdicts = (pages: readonly WireSearch[]): TestVerdict[] =>
  mergeVerdicts(
    pages.flatMap(({ tests }) =>
      tests.map((row) => ({
        testId: row.test_id,
        name: row.test_name,
        health: row.health_status,
        impact: row.failed_executions_impact,
        quarantined: row.state === 'quarantined'
      }))
    )
  )

const toTestReading = (row: WireReading): TestReading => ({
  testId: row.test_id,
  name: row.test_name,
  health: row.health_status,
  impact: row.failed_executions_impact,
  since: timeOf(row.health_status_started_at),
  place: { pipeline: row.pipeline_name, job: row.job_name },
  state: row.state === 'quarantined' || row.state === 'skipped' ? row.state : null
})

const toQuarantine = (state: WireQuarantine): Quarantine => ({
  id: state.id,
  testId: state.test_id,
  name: state.test_name,
  health: state.health_status,
  byHand: state.source === 'manual',
  reason: state.reason,
  at: Date.parse(state.created_at),
  endsWhenHealthy: state.unquarantine_when_healthy,
  branch: state.branch_name,
  pipeline: state.pipeline_name,
  job: state.job_name
})

/** Mergify gives the ratios as shares from 0 to 1. */
const toProfile = (wire: WireProfile): TestProfile => ({
  failureRate: wire.failure_ratio,
  successRate: wire.success_ratio,
  lastFailureAt: timeOf(wire.last_failure_at),
  lastSuccessAt: timeOf(wire.last_success_at),
  file: wire.test_filepath,
  functionName: wire.test_function_name,
  framework: wire.test_framework,
  frameworkVersion: wire.test_framework_version,
  language: wire.test_programming_language
})

const toChanges = ({ transitions }: WireTransitions): HealthChange[] =>
  transitions.map(({ at, health_status, exception_type, pull_request }) => ({
    at: Date.parse(at),
    health: health_status,
    exceptionType: exception_type,
    pullRequest: pull_request && { number: pull_request.number, title: pull_request.title }
  }))

const toTestFailures = ({ failures }: WireTestFailures): TestFailure[] =>
  failures.map((failure) => ({
    exceptionType: failure.exception_type,
    message: failure.exception_message,
    count: failure.failure_count,
    lastAt: Date.parse(failure.last_failure_at)
  }))

const toFailedTests = ({ failed_jobs }: WireFailureFirst) =>
  [...new Set(failed_jobs.flatMap((job) => job.failing_tests))].slice(0, FAILED_TEST_LIMIT)

const toFailureSamples = ({ failures }: WireFailures): FailureSample[] =>
  failures.map((failure) => ({
    exceptionType: failure.exception_type,
    message: failure.exception_message,
    count: failure.failure_count
  }))

const timeOf = (eta: string | null | undefined) => (eta ? Date.parse(eta) : null)

const STAGE_BY_CODE = new Map<string, BatchStage>([
  ['preparing', 'preparing'],
  ['running', 'testing'],
  ['bisecting', 'splitting'],
  ['waiting_for_merge', 'passed'],
  ['failed', 'failed'],
  ['merged', 'merged'],
  ['waiting_for_previous_batches', 'behind'],
  ['waiting_for_later_batch', 'needs-later'],
  ['waiting_for_requeue', 'retesting'],
  ['waiting_schedule', 'scheduled'],
  ['waiting_for_checks_slot', 'needs-slot'],
  ['frozen', 'frozen']
])

/** Whether a batch is over: what was in it has merged, or has been taken out of the queue. */
const isOver = ({ status }: WireBatch) => status?.code === 'merged' || status?.code === 'failed'

/** Those of a batch, and of the parts it is split into, as Mergify does not promise that it lists the latter in both. */
function membersOf({ pull_requests, sub_batches }: WireBatch): WireQueued[] {
  return [...pull_requests, ...(sub_batches ?? []).filter((part) => !isOver(part)).flatMap(membersOf)]
}

/** `queued` are the numbers of all that are in the queue: a part may outlast its pull requests there. */
function toBatch(batch: WireBatch, queued: ReadonlySet<number>): QueueBatch {
  const { status, checks_summary, sub_batches } = batch
  const { passed, total, failed = 0 } = checks_summary
  return {
    stage: STAGE_BY_CODE.get(status?.code ?? '') ?? 'unknown',
    checks: { passed, total, failed },
    pullRequests: [...new Set(membersOf(batch).map(({ number }) => number))].filter((number) => queued.has(number)),
    parts: (sub_batches ?? []).map((part) => toBatch(part, queued)).filter(({ pullRequests }) => pullRequests.length > 0)
  }
}

/** Batched pull requests are ahead of waiting ones. Each has one place, the first it is found in. */
function toReading(repository: RepositoryRef, { batches, waiting_pull_requests, forming_batches = [], pause }: WireStatus): QueueReading {
  const queued = new Set<number>()
  const listed: { pull: WireQueued; batch: WireBatch | null }[] = [
    ...batches.flatMap((batch) => membersOf(batch).map((pull) => ({ pull, batch }))),
    ...waiting_pull_requests.map((pull) => ({ pull, batch: null }))
  ]
  const places = listed.filter(({ pull }) => !queued.has(pull.number) && queued.add(pull.number)).map(({ pull, batch }, index): QueuePlace => {
    const { number, title = '', url = pullRequestUrl({ repository, number }), author } = pull
    const checks = batch && { passed: batch.checks_summary.passed, total: batch.checks_summary.total }
    return {
      entry: { number, position: index + 1, checks, estimatedMergeAt: timeOf(pull.estimated_merge_at ?? batch?.estimated_merge_at) },
      title,
      url,
      author: author?.login ?? ''
    }
  })
  const known = batches.map((batch) => toBatch(batch, queued))
  const batched = new Set(known.flatMap(({ pullRequests }) => pullRequests))
  const forming = forming_batches.map(({ pull_request_numbers, target_size, batch_max_start_at }) => ({
    pullRequests: pull_request_numbers.filter((number) => queued.has(number) && !batched.has(number)),
    target: target_size,
    startsBy: timeOf(batch_max_start_at)
  }))
  return { places, batches: known, forming: forming.filter(({ pullRequests }) => pullRequests.length > 0), pause: pause?.paused ? { reason: pause.reason ?? null } : null }
}

/** The journal also has what pull request rules merged past the queue. */
const toMerges = (repository: RepositoryRef, { commits }: WireJournal): QueueMerge[] =>
  commits
    .filter(({ origin }) => origin !== 'merge_action')
    .flatMap(({ merged_at, pull_requests }) =>
      pull_requests.map(({ number, title, html_url, author }) => ({
        number,
        title: title ?? '',
        url: html_url ?? pullRequestUrl({ repository, number }),
        author: author?.login ?? '',
        at: Date.parse(merged_at)
      }))
    )

/** An event that names no pull request is nobody's departure. */
const toDepartures = ({ events }: WireLogs): DepartureEvent[] =>
  events.flatMap(({ received_at, pull_request, metadata }) =>
    pull_request === null
      ? []
      : [
          {
            number: pull_request,
            at: Date.parse(received_at),
            merged: metadata.merged,
            checksFailed: metadata.dequeue_code === 'CHECKS_FAILED',
            reason: metadata.reason,
            batchId: metadata.batch_id,
            failedChecks: [...new Set(metadata.unsuccessful_checks.map((check) => check.name))]
          }
        ]
  )

/** The API path of the next page, or null when there is none. A link that leads away from the API is not followed. */
function nextPagePath(link: string | null): string | null {
  const target = link?.match(/<([^<>]*)>[^<]*?;\s*rel="?next\b/)?.[1]
  if (target === undefined || !URL.canParse(target, BASE_URL)) return null
  const url = new URL(target, BASE_URL)
  const api = new URL(BASE_URL)
  if (url.origin !== api.origin || !url.pathname.startsWith(`${api.pathname}/`)) return null
  return `${url.pathname.slice(api.pathname.length)}${url.search}`
}

/** `Retry-After` is a number of seconds or an HTTP date. */
function parseRetryAfter(header: string | null): number | undefined {
  if (header === null) return undefined
  if (/^\d+$/.test(header)) return Number(header) * 1000
  const at = Date.parse(header)
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now())
}

/** Encodes a query value as `fetch` sends it, so that its length can be measured. Unlike `encodeURIComponent`, never throws. */
const encodeQueryValue = (value: string) => encodeURIComponent(value.toWellFormed()).replaceAll("'", '%27')

function queryString(query: Record<string, string | readonly string[]>): string {
  const pairs = Object.entries(query).flatMap(([name, value]) =>
    [value].flat().map((one) => `${name}=${encodeQueryValue(one)}`)
  )
  return pairs.length === 0 ? '' : `?${pairs.join('&')}`
}

/**
 * Splits the values of one query parameter so that each batch adds at most `room` characters to a URL.
 * A value that is longer than that by itself makes a batch of its own.
 */
function batchByQueryLength(name: string, values: readonly string[], room: number): string[][] {
  const batches: string[][] = []
  let left = 0
  for (const value of values) {
    // The leading `?` counts for the `&` that joins the pair to the rest.
    const length = queryString({ [name]: value }).length
    if (batches.length === 0 || length > left) {
      batches.push([])
      left = room
    }
    batches[batches.length - 1].push(value)
    left -= length
  }
  return batches
}

const errorCodeOf = ({ json }: Reply) => REFUSAL_BY_ERROR_CODE.get(isObject(json) ? json.error_code : undefined)

function detailOf({ json }: Reply, token: string): string | null {
  const detail = isObject(json) ? json.detail : null
  // Checked before the cut, which could leave part of the token.
  return typeof detail === 'string' && !detail.includes(token) ? detail.slice(0, DETAIL_LIMIT) : null
}

function codeForStatus(status: number): RefusalCode {
  if (status === 402) return 'quarantine-not-in-plan'
  if (status === 404) return 'repository-inaccessible'
  if (status === 429) return 'rate-limited'
  return status >= 500 ? 'unavailable' : 'unknown'
}

function refusalFor(reply: Reply, token: string, notFound?: RefusalCode) {
  const fromStatus = reply.status === 404 && notFound ? notFound : codeForStatus(reply.status)
  return refuse(errorCodeOf(reply) ?? fromStatus, detailOf(reply, token), reply.retryAfterMs)
}

const repositoryPath = ({ owner, name }: RepositoryRef) =>
  `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`
const journalPath = ({ owner, name }: RepositoryRef) =>
  `/orgs/${encodeURIComponent(owner)}/repositories/${encodeURIComponent(name)}/merge-queue/merge-journal`
const testEnginePath = ({ owner, name }: RepositoryRef) =>
  `/ci/${encodeURIComponent(owner)}/repositories/${encodeURIComponent(name)}`
const testSearchPath = (repository: RepositoryRef) => `${testEnginePath(repository)}/search/tests`
const testStatesPath = (repository: RepositoryRef) => `${testEnginePath(repository)}/test-states`
const pullRequestPath = ({ repository, number }: PullRequestRef) =>
  `${repositoryPath(repository)}/merge-queue/pull/${number}`

export function createMergifyClient(deps: {
  fetch: FetchLike
  token: () => Promise<Result<string | null>>
}): MergeQueue & TestHealth & TokenVerifier {
  /** Null when no answer came back. The error is dropped, because its message may repeat the token. */
  async function send(token: string, method: string, path: string, { query = {}, body }: RequestOptions = {}): Promise<Reply | null> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      'Mergify-Version': API_VERSION,
      Accept: 'application/json'
    }
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    try {
      const response = await deps.fetch(`${BASE_URL}${path}${queryString(query)}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS)
      })
      return {
        status: response.status,
        json: parseJson(await response.text()),
        link: response.headers.get('Link'),
        retryAfterMs: parseRetryAfter(response.headers.get('Retry-After'))
      }
    } catch {
      return null
    }
  }

  /** The one endpoint that needs no permission, so being denied here means the credential itself is refused. */
  async function readUser(token: string): Promise<Result<unknown>> {
    const reply = await send(token, 'GET', '/user')
    if (!reply) return refuse('unavailable')
    if (succeeded(reply)) return ok(reply.json)
    return deniesAccess(reply) ? refuse('credential-rejected') : refusalFor(reply, token)
  }

  async function explainDenial(reply: Reply, token: string): Promise<Result<never>> {
    const user = await readUser(token)
    if (user.ok) return refuse('repository-inaccessible', detailOf(reply, token))
    const { code, retryAfterMs } = user.refusal
    return code === 'credential-rejected' || code === 'rate-limited' ? user : refuse('unavailable', null, retryAfterMs)
  }

  async function request(method: string, path: string, options: EndpointOptions = {}): Promise<Result<Reply>> {
    const stored = await deps.token()
    if (!stored.ok) return stored
    const token = stored.value
    if (token === null) return refuse('not-connected')
    const reply = await send(token, method, path, options)
    if (!reply) return refuse('unavailable')
    if (succeeded(reply)) return ok(reply)
    return deniesAccess(reply) && !errorCodeOf(reply)
      ? explainDenial(reply, token)
      : refusalFor(reply, token, options.notFound)
  }

  async function command(pullRequest: PullRequestRef, name: 'queue' | 'dequeue'): Promise<Result<void>> {
    const answer = await request('POST', `${pullRequestPath(pullRequest)}/${name}`)
    return answer.ok ? ok(undefined) : answer
  }

  /** One GET whose body must have the expected shape. */
  async function get<Wire, T>(
    path: string,
    isWire: (json: unknown) => json is Wire,
    toValue: (wire: Wire) => T,
    options: EndpointOptions
  ): Promise<Result<T>> {
    const answer = await request('GET', path, options)
    if (!answer.ok) return answer
    const { json } = answer.value
    return isWire(json) ? ok(toValue(json)) : refuse('unexpected-response')
  }

  const read = (repository: RepositoryRef) =>
    get(`${repositoryPath(repository)}/merge-queue/status`, isStatus, (status) => toReading(repository, status), { notFound: 'no-merge-queue' })

  /** Asks for twice as many, as a page counts the merges past the queue too. */
  const merges = (repository: RepositoryRef, limit: number) =>
    get(journalPath(repository), isJournal, (journal) => toMerges(repository, journal).slice(0, limit), { query: { per_page: String(2 * limit) } })

  /** Follows next links for at most `limit` pages. `truncated` says that there were more. */
  async function readPages<Wire>(
    firstPath: string,
    isPage: (json: unknown) => json is Wire,
    { limit, query: firstQuery, notFound }: EndpointOptions & { limit: number }
  ): Promise<Result<{ pages: Wire[]; truncated: boolean }>> {
    const pages: Wire[] = []
    let path: string | null = firstPath
    // The next-page link carries its own query, so only the first request is given one.
    let query = firstQuery
    while (path !== null && pages.length < limit) {
      const answer: Result<Reply> = await request('GET', path, { query, notFound })
      if (!answer.ok) return answer
      const { json, link } = answer.value
      if (!isPage(json)) return refuse('unexpected-response')
      pages.push(json)
      path = nextPagePath(link)
      query = undefined
    }
    return ok({ pages, truncated: path !== null })
  }

  async function unqueued(repository: RepositoryRef, base: string): Promise<Result<UnqueuedPullRequests>> {
    const answer = await readPages(`${repositoryPath(repository)}/merge-queue/unqueued-pulls`, isUnqueued, {
      limit: UNQUEUED_PAGE_LIMIT,
      query: { branch: base, per_page: '100' }
    })
    if (!answer.ok) return answer
    const listed = answer.value.pages.flatMap(({ pull_requests }) => pull_requests)
    return ok(new Map(listed.map(({ number, state }) => [number, state === 'ready' ? 'ready' : 'waiting'])))
  }

  async function departuresSince(repository: RepositoryRef, since: number): Promise<Result<DepartureEvent[]>> {
    const answer = await readPages(`${repositoryPath(repository)}/logs`, isLogs, {
      limit: LOG_PAGE_LIMIT,
      query: { event_type: 'action.queue.leave', received_from: new Date(since).toISOString(), per_page: '100' }
    })
    return answer.ok ? ok(answer.value.pages.flatMap(toDepartures)) : answer
  }

  const searchTests = (repository: RepositoryRef, filter: Record<string, readonly string[]>, limit: number) =>
    readPages(testSearchPath(repository), isSearch, {
      ...TEST_ENGINE,
      limit,
      query: { ...filter, ...SEARCH_PAGE_SIZE }
    })

  async function tests(repository: RepositoryRef, which: { healths: readonly Health[] } | { name: string }): Promise<Result<{ readings: TestReading[]; truncated: boolean }>> {
    const filter: Record<string, string | readonly string[]> = 'name' in which ? { test_name: which.name } : { health_status: which.healths }
    const answer = await readPages(testSearchPath(repository), isReadings, { ...TEST_ENGINE, limit: BACKLOG_PAGE_LIMIT, query: { ...filter, ...SEARCH_PAGE_SIZE } })
    if (!answer.ok) return answer
    const { pages, truncated } = answer.value
    const readings = pages.flatMap((page) => page.tests.map(toTestReading))
    // Mergify takes a name for a pattern, which can match other tests too.
    return ok({ readings: 'name' in which ? readings.filter(({ name }) => name === which.name) : readings, truncated })
  }

  async function quarantines(repository: RepositoryRef): Promise<Result<{ quarantines: Quarantine[]; truncated: boolean }>> {
    const answer = await readPages(testStatesPath(repository), isQuarantines, { ...TEST_ENGINE, limit: BACKLOG_PAGE_LIMIT, query: { state: 'quarantined', ...SEARCH_PAGE_SIZE } })
    if (!answer.ok) return answer
    const { pages, truncated } = answer.value
    return ok({ quarantines: pages.flatMap((page) => page.test_states.map(toQuarantine)), truncated })
  }

  async function facts(repository: RepositoryRef, testId: string): Promise<Result<TestFacts>> {
    const path = `${testEnginePath(repository)}/tests/${encodeURIComponent(testId)}`
    const [profile, changes, failures] = await Promise.all([
      get(path, isProfile, toProfile, TEST_ENGINE),
      get(`${path}/health-transitions`, isTransitions, toChanges, { ...TEST_ENGINE, query: { window: '90d' } }),
      get(`${path}/failures`, isTestFailures, toTestFailures, TEST_ENGINE)
    ])
    if (!profile.ok && !changes.ok && !failures.ok) return profile
    return ok({ profile: profile.ok ? profile.value : null, changes: changes.ok ? changes.value : [], failures: failures.ok ? failures.value : [] })
  }

  async function lift(repository: RepositoryRef, quarantineId: string): Promise<Result<void>> {
    const answer = await request('DELETE', `${testStatesPath(repository)}/${encodeURIComponent(quarantineId)}`, { notFound: 'not-quarantined' })
    return answer.ok || answer.refusal.code === 'not-quarantined' ? ok(undefined) : answer
  }

  async function backlog(repository: RepositoryRef): Promise<Result<{ tests: TestVerdict[]; truncated: boolean }>> {
    const answer = await searchTests(repository, { health_status: ['flaky', 'broken'] }, BACKLOG_PAGE_LIMIT)
    if (!answer.ok) return answer
    const { pages, truncated } = answer.value
    return ok({ tests: toVerdicts(pages), truncated })
  }

  /** All or nothing: a test missing from a partial answer would pass for healthy. */
  async function verdicts(repository: RepositoryRef, testNames: readonly string[]): Promise<Result<TestVerdict[]>> {
    const room = URL_LIMIT - `${BASE_URL}${testSearchPath(repository)}${queryString(SEARCH_PAGE_SIZE)}`.length
    const pages: WireSearch[] = []
    // No name makes no batch: with nothing to filter on, Mergify would answer every test of the repository.
    for (const batch of batchByQueryLength('test_name', testNames, room)) {
      const answer = await searchTests(repository, { test_name: batch }, VERDICT_PAGE_LIMIT)
      if (!answer.ok) return answer
      if (answer.value.truncated) return refuse('unexpected-response')
      pages.push(...answer.value.pages)
    }
    return ok(toVerdicts(pages))
  }

  async function quarantine(repository: RepositoryRef, testName: string, reason: string): Promise<Result<void>> {
    const answer = await request('POST', testStatesPath(repository), {
      ...TEST_ENGINE,
      body: { state: 'quarantined', test_name: testName, reason, unquarantine_when_healthy: true }
    })
    return answer.ok ? ok(undefined) : answer
  }

  return {
    verify: async (token) => {
      const user = await readUser(token)
      if (!user.ok) return user
      return isUser(user.value) ? ok({ login: user.value.login }) : refuse('unexpected-response')
    },
    read,
    unqueued,
    departuresSince,
    merges,
    queue: (pullRequest) => command(pullRequest, 'queue'),
    dequeue: (pullRequest) => command(pullRequest, 'dequeue'),
    tests,
    quarantines,
    healthyCount: (repository) => get(`${testEnginePath(repository)}/tests/stats/healthy_tests`, isStat, ({ value }) => value, TEST_ENGINE),
    facts,
    lift,
    backlog,
    verdicts,
    failedTests: (repository, batchId) =>
      get(
        `${testEnginePath(repository)}/test-selection/batches/${encodeURIComponent(batchId)}/failure-first`,
        isFailureFirst,
        toFailedTests,
        TEST_ENGINE
      ),
    failures: (repository, testId) =>
      get(
        `${testEnginePath(repository)}/tests/${encodeURIComponent(testId)}/failures`,
        isFailures,
        toFailureSamples,
        TEST_ENGINE
      ),
    quarantine
  }
}
