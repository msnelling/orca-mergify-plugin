import {
  type MergeQueue,
  ok,
  type QueueReading,
  type RefusalCode,
  refuse,
  type Result,
  type TokenVerifier
} from '../application/ports.ts'
import type { DepartureEvent, PullRequestRef, QueueEntry, RepositoryRef } from '../domain/queue.ts'

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; redirect: 'error'; signal?: AbortSignal }
) => Promise<{ status: number; headers: { get(name: string): string | null }; text(): Promise<string> }>

const BASE_URL = 'https://api.mergify.com/v1'
const API_VERSION = '2026-12-14'
const TIMEOUT_MS = 20_000
const DETAIL_LIMIT = 200
const LOG_PAGE_LIMIT = 5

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

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null
const isUser = (value: unknown): value is { login: string } => isRecord(value) && typeof value.login === 'string'
const succeeded = (reply: Reply) => reply.status >= 200 && reply.status < 300
/** Mergify answers both for a refused credential and for a missing permission. */
const deniesAccess = (reply: Reply) => reply.status === 401 || reply.status === 403

// The wire shapes, down to the fields that are read.
type WireEta = string | null | undefined
type WireWaiting = { number: number; estimated_merge_at?: string | null }
type WireBatch = {
  estimated_merge_at: string | null
  checks_summary: { passed: number; total: number }
  pull_requests: WireWaiting[]
}
type WireStatus = { batches: WireBatch[]; waiting_pull_requests: WireWaiting[]; pause?: { paused: boolean } | null }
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
type WireLogs = { events: WireLeaveEvent[] }

const isArrayOf = <T>(value: unknown, isItem: (item: unknown) => item is T): value is T[] =>
  Array.isArray(value) && value.every(isItem)
const isTimestamp = (value: unknown): value is string => typeof value === 'string' && !Number.isNaN(Date.parse(value))
const isEta = (value: unknown): value is WireEta => value === undefined || value === null || isTimestamp(value)

const isWaiting = (value: unknown): value is WireWaiting =>
  isRecord(value) && typeof value.number === 'number' && isEta(value.estimated_merge_at)

const isBatch = (value: unknown): value is WireBatch =>
  isRecord(value) &&
  (value.estimated_merge_at === null || isTimestamp(value.estimated_merge_at)) &&
  isRecord(value.checks_summary) &&
  typeof value.checks_summary.passed === 'number' &&
  typeof value.checks_summary.total === 'number' &&
  isArrayOf(value.pull_requests, isWaiting)

const isStatus = (value: unknown): value is WireStatus =>
  isRecord(value) &&
  isArrayOf(value.batches, isBatch) &&
  isArrayOf(value.waiting_pull_requests, isWaiting) &&
  (value.pause === undefined ||
    value.pause === null ||
    (isRecord(value.pause) && typeof value.pause.paused === 'boolean'))

const isCheck = (value: unknown): value is { name: string } => isRecord(value) && typeof value.name === 'string'

const isLeaveEvent = (value: unknown): value is WireLeaveEvent =>
  isRecord(value) &&
  isTimestamp(value.received_at) &&
  (value.pull_request === null || typeof value.pull_request === 'number') &&
  isRecord(value.metadata) &&
  typeof value.metadata.reason === 'string' &&
  typeof value.metadata.merged === 'boolean' &&
  typeof value.metadata.dequeue_code === 'string' &&
  (value.metadata.batch_id === null || typeof value.metadata.batch_id === 'string') &&
  isArrayOf(value.metadata.unsuccessful_checks, isCheck)

const isLogs = (value: unknown): value is WireLogs => isRecord(value) && isArrayOf(value.events, isLeaveEvent)

const timeOf = (eta: WireEta) => (eta ? Date.parse(eta) : null)

/** Batched pull requests are ahead of waiting ones; each is behind the one listed before it. */
function toReading({ batches, waiting_pull_requests, pause }: WireStatus): QueueReading {
  const listed = [
    ...batches.flatMap((batch) =>
      batch.pull_requests.map((pull) => ({
        number: pull.number,
        checks: { passed: batch.checks_summary.passed, total: batch.checks_summary.total },
        estimatedMergeAt: timeOf(pull.estimated_merge_at ?? batch.estimated_merge_at)
      }))
    ),
    ...waiting_pull_requests.map((pull) => ({
      number: pull.number,
      checks: null,
      estimatedMergeAt: timeOf(pull.estimated_merge_at)
    }))
  ]
  const entries: QueueEntry[] = listed.map((entry, index) => ({
    ...entry,
    position: index + 1,
    ahead: listed[index - 1]?.number ?? null
  }))
  return { entries, paused: pause?.paused ?? false }
}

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
            code: metadata.dequeue_code,
            reason: metadata.reason,
            batchId: metadata.batch_id,
            failedChecks: metadata.unsuccessful_checks.map((check) => check.name)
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

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** `Retry-After` is a number of seconds or an HTTP date. */
function parseRetryAfter(header: string | null): number | undefined {
  if (header === null) return undefined
  if (/^\d+$/.test(header)) return Number(header) * 1000
  const at = Date.parse(header)
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now())
}

function queryString(query: Record<string, string | readonly string[]>): string {
  const pairs = Object.entries(query).flatMap(([name, value]) =>
    [value].flat().map((one) => `${name}=${encodeURIComponent(one)}`)
  )
  return pairs.length === 0 ? '' : `?${pairs.join('&')}`
}

const errorCodeOf = ({ json }: Reply) => REFUSAL_BY_ERROR_CODE.get(isRecord(json) ? json.error_code : undefined)

function detailOf({ json }: Reply, token: string): string | null {
  const detail = isRecord(json) ? json.detail : null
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
const pullRequestPath = ({ repository, number }: PullRequestRef) =>
  `${repositoryPath(repository)}/merge-queue/pull/${number}`

export function createMergifyClient(deps: {
  fetch: FetchLike
  token: () => Promise<string | null>
}): MergeQueue & TokenVerifier {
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
    const token = await deps.token()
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

  async function read(repository: RepositoryRef): Promise<Result<QueueReading>> {
    const answer = await request('GET', `${repositoryPath(repository)}/merge-queue/status`, {
      notFound: 'no-merge-queue'
    })
    if (!answer.ok) return answer
    const { json } = answer.value
    return isStatus(json) ? ok(toReading(json)) : refuse('unexpected-response')
  }

  async function departuresSince(repository: RepositoryRef, since: number): Promise<Result<DepartureEvent[]>> {
    const departures: DepartureEvent[] = []
    let path: string | null = `${repositoryPath(repository)}/logs`
    // The next-page link carries its own query, so only the first request is given one.
    let query: RequestOptions['query'] = {
      event_type: 'action.queue.leave',
      received_from: new Date(since).toISOString(),
      per_page: '100'
    }
    for (let page = 0; path !== null && page < LOG_PAGE_LIMIT; page++) {
      const answer: Result<Reply> = await request('GET', path, { query })
      if (!answer.ok) return answer
      const { json, link } = answer.value
      if (!isLogs(json)) return refuse('unexpected-response')
      departures.push(...toDepartures(json))
      path = nextPagePath(link)
      query = undefined
    }
    return ok(departures)
  }

  return {
    verify: async (token) => {
      const user = await readUser(token)
      if (!user.ok) return user
      return isUser(user.value) ? ok({ login: user.value.login }) : refuse('unexpected-response')
    },
    read,
    departuresSince,
    queue: (pullRequest) => command(pullRequest, 'queue'),
    dequeue: (pullRequest) => command(pullRequest, 'dequeue')
  }
}
