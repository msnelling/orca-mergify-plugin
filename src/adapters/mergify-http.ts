import { type MergeQueue, ok, type RefusalCode, refuse, type Result, type TokenVerifier } from '../application/ports.ts'
import type { PullRequestRef } from '../domain/queue.ts'

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; redirect: 'error'; signal?: AbortSignal }
) => Promise<{ status: number; headers: { get(name: string): string | null }; text(): Promise<string> }>

const BASE_URL = 'https://api.mergify.com/v1'
const API_VERSION = '2026-12-14'
const TIMEOUT_MS = 20_000
const DETAIL_LIMIT = 200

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
type Reply = { status: number; json: unknown; link: string | null; retryAfterMs: number | undefined }

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null
const isUser = (value: unknown): value is { login: string } => isRecord(value) && typeof value.login === 'string'
const succeeded = (reply: Reply) => reply.status >= 200 && reply.status < 300
/** Mergify answers both for a refused credential and for a missing permission. */
const deniesAccess = (reply: Reply) => reply.status === 401 || reply.status === 403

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

const refusalFor = (reply: Reply, token: string) =>
  refuse(errorCodeOf(reply) ?? codeForStatus(reply.status), detailOf(reply, token), reply.retryAfterMs)

const pullRequestPath = ({ repository, number }: PullRequestRef) =>
  `/repos/${repository.owner}/${repository.name}/merge-queue/pull/${number}`

export function createMergifyClient(deps: {
  fetch: FetchLike
  token: () => Promise<string | null>
}): Pick<MergeQueue, 'queue' | 'dequeue'> & TokenVerifier {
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

  async function request(method: string, path: string, options?: RequestOptions): Promise<Result<Reply>> {
    const token = await deps.token()
    if (token === null) return refuse('not-connected')
    const reply = await send(token, method, path, options)
    if (!reply) return refuse('unavailable')
    if (succeeded(reply)) return ok(reply)
    return deniesAccess(reply) && !errorCodeOf(reply) ? explainDenial(reply, token) : refusalFor(reply, token)
  }

  async function command(pullRequest: PullRequestRef, name: 'queue' | 'dequeue'): Promise<Result<void>> {
    const answer = await request('POST', `${pullRequestPath(pullRequest)}/${name}`)
    return answer.ok ? ok(undefined) : answer
  }

  return {
    verify: async (token) => {
      const user = await readUser(token)
      if (!user.ok) return user
      return isUser(user.value) ? ok({ login: user.value.login }) : refuse('unexpected-response')
    },
    queue: (pullRequest) => command(pullRequest, 'queue'),
    dequeue: (pullRequest) => command(pullRequest, 'dequeue')
  }
}
