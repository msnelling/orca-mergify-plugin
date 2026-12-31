import { assert, test } from 'orca/testing'
import { BACKLOG_LIMIT, ok, type Refusal, refuse, type Result } from '../application/ports.ts'
import { ref418, repo } from '../application/watch-harness.ts'
import { type FakeRoute, fakeFetch } from './fake-fetch.ts'
import { createMergifyClient } from './mergify-http.ts'

const API = 'https://api.mergify.com/v1'
const QUEUE = '/repos/acme/api/merge-queue/pull/418/queue'
const DEQUEUE = '/repos/acme/api/merge-queue/pull/418/dequeue'
const octoDev = { status: 200, body: { id: 1, login: 'octo-dev' } }

function client(routes: readonly FakeRoute[], token: Result<string | null> = ok('mut_test_0000')) {
  const fetch = fakeFetch(routes)
  return { api: createMergifyClient({ fetch, token: async () => token }), fetch }
}

function refusalOf(result: Result<unknown>): Refusal {
  assert.equal(result.ok, false)
  return (result as { refusal: Refusal }).refusal
}

test('every request carries the bearer token, the pinned version, and goes only to the Mergify API', async () => {
  const c = client([['GET', '/user', octoDev]])
  assert.deepEqual(await c.api.verify('mut_test_0000'), ok({ login: 'octo-dev' }))
  const call = c.fetch.calls[0]
  assert.equal(call.url, 'https://api.mergify.com/v1/user')
  assert.deepEqual(call.headers, {
    Authorization: 'Bearer mut_test_0000',
    'Mergify-Version': '2026-12-14',
    Accept: 'application/json'
  })
  assert.equal(call.redirect, 'error')
})

test('verify uses the token it is given, not the stored one', async () => {
  const c = client([['GET', '/user', octoDev]], ok('mut_old_0000'))
  await c.api.verify('mut_test_0000')
  assert.equal(c.fetch.calls[0].headers.Authorization, 'Bearer mut_test_0000')
})

for (const status of [401, 403])
  test(`verify takes a ${status} as the answer, without asking again`, async () => {
    const c = client([['GET', '/user', { status, body: { detail: 'Refused.' } }]])
    assert.deepEqual(await c.api.verify('mut_test_0000'), refuse('credential-rejected'))
    assert.equal(c.fetch.calls.length, 1)
  })

test('with no stored token, or one that cannot be read, nothing is sent and the refusal says which', async () => {
  for (const [token, refusal] of [[ok(null), refuse('not-connected')], [refuse('secrets-unavailable'), refuse('secrets-unavailable')]] as const) {
    const c = client([], token)
    assert.deepEqual(await c.api.dequeue(ref418), refusal)
    assert.equal(c.fetch.calls.length, 0)
  }
})

test('a 401 means the credential is rejected', async () => {
  const c = client([
    ['POST', DEQUEUE, { status: 401, body: { detail: 'Unauthorized' } }],
    ['GET', '/user', { status: 401, body: { detail: 'Unauthorized' } }]
  ])
  assert.deepEqual(await c.api.dequeue(ref418), refuse('credential-rejected'))
})

test('a 403 without a repository-level code is checked against /user: failing there rejects the credential', async () => {
  const c = client([
    ['POST', DEQUEUE, { status: 403, body: { detail: 'Forbidden' } }],
    ['GET', '/user', { status: 403, body: { detail: 'Forbidden' } }]
  ])
  assert.deepEqual(await c.api.dequeue(ref418), refuse('credential-rejected'))
  assert.deepEqual(c.fetch.calls.map((x) => x.url), [`${API}${DEQUEUE}`, `${API}/user`])
})

test('passing there marks only that repository inaccessible', async () => {
  const c = client([
    ['POST', DEQUEUE, { status: 403, body: { detail: 'Forbidden' } }],
    ['GET', '/user', octoDev]
  ])
  assert.deepEqual(await c.api.dequeue(ref418), refuse('repository-inaccessible', 'Forbidden'))
})

for (const [code, refusal] of [
  ['REPOSITORY_WRITE_ROLE_REQUIRED', 'write-role-required'],
  ['REPOSITORY_READ_ROLE_REQUIRED', 'repository-inaccessible'],
  ['COMMAND_RESTRICTED', 'command-restricted']
] as const)
  test(`a 403 ${code} is a repository-level refusal and never questions the credential`, async () => {
    const c = client([['POST', DEQUEUE, { status: 403, body: { detail: 'No.', error_code: code } }]])
    assert.deepEqual(await c.api.dequeue(ref418), refuse(refusal, 'No.'))
    assert.equal(c.fetch.calls.length, 1)
  })

for (const [status, code] of [
  [418, 'unavailable'],
  [429, 'rate-limited'],
  [500, 'unavailable'],
  [503, 'unavailable']
] as const)
  test(`when the /user check itself answers ${status} the credential is kept`, async () => {
    const c = client([
      ['POST', DEQUEUE, { status: 403, body: { detail: 'Forbidden' } }],
      ['GET', '/user', { status, body: {} }]
    ])
    assert.equal(refusalOf(await c.api.dequeue(ref418)).code, code)
  })

test('when the /user check cannot be sent the credential is kept', async () => {
  const c = client([
    ['POST', DEQUEUE, { status: 403, body: { detail: 'Forbidden' } }],
    ['GET', '/user', () => { throw new Error('connect failed') }]
  ])
  assert.deepEqual(await c.api.dequeue(ref418), refuse('unavailable'))
})

test('429 and 5xx carry Retry-After, in seconds or as a date', async () => {
  const seconds = client([['POST', DEQUEUE, { status: 429, body: {}, headers: { 'Retry-After': '120' } }]])
  assert.deepEqual(await seconds.api.dequeue(ref418), refuse('rate-limited', null, 120_000))

  const inTwoMinutes = new Date(Date.now() + 120_000).toUTCString()
  const date = client([['POST', DEQUEUE, { status: 503, body: {}, headers: { 'Retry-After': inTwoMinutes } }]])
  const refusal = refusalOf(await date.api.dequeue(ref418))
  assert.equal(refusal.code, 'unavailable')
  const wait = refusal.retryAfterMs ?? 0
  assert.ok(wait > 100_000 && wait <= 120_000, `waits ${wait} ms`)

  const none = client([['POST', DEQUEUE, { status: 502, body: '<html>Bad Gateway</html>' }]])
  assert.deepEqual(await none.api.dequeue(ref418), refuse('unavailable'))
})

test('a Retry-After that is neither is ignored', async () => {
  const c = client([['POST', DEQUEUE, { status: 429, body: {}, headers: { 'Retry-After': 'soon' } }]])
  assert.deepEqual(await c.api.dequeue(ref418), refuse('rate-limited'))
})

test('a network failure is unavailable, and its message never reaches the refusal', async () => {
  const c = client([['POST', DEQUEUE, () => { throw new Error('connect failed for Bearer mut_test_0000') }]])
  const r = await c.api.dequeue(ref418)
  assert.deepEqual(r, refuse('unavailable'))
  assert.ok(!JSON.stringify(r).includes('mut_test_0000'))
})

test("an unknown error_code falls back to the status; an unknown status is unknown with Mergify's detail, cut to 200 characters", async () => {
  const c = client([['POST', DEQUEUE, { status: 418, body: { detail: 'd'.repeat(500), error_code: 'SOMETHING_NEW' } }]])
  assert.deepEqual(await c.api.dequeue(ref418), refuse('unknown', 'd'.repeat(200)))
})

for (const [status, refusal] of [
  [402, 'quarantine-not-in-plan'],
  [404, 'repository-inaccessible']
] as const)
  test(`a ${status} with no known code is ${refusal}`, async () => {
    const c = client([['POST', DEQUEUE, { status, body: { detail: 'Refused.' } }]])
    assert.deepEqual(await c.api.dequeue(ref418), refuse(refusal, 'Refused.'))
  })

test('a 2xx whose body is not the expected shape is unexpected-response, not a crash', async () => {
  for (const body of ['not json', {}, { login: 7 }, null]) {
    const c = client([['GET', '/user', { status: 200, body }]])
    assert.deepEqual(await c.api.verify('mut_test_0000'), refuse('unexpected-response'))
  }
})

test('queue and dequeue post to the pull request and accept an empty body', async () => {
  const c = client([
    ['POST', QUEUE, { status: 202 }],
    ['POST', DEQUEUE, { status: 204 }]
  ])
  assert.deepEqual(await c.api.queue(ref418), ok(undefined))
  assert.deepEqual(await c.api.dequeue(ref418), ok(undefined))
  assert.deepEqual(c.fetch.calls.map((x) => [x.method, x.url, x.body]), [
    ['POST', `${API}${QUEUE}`, undefined],
    ['POST', `${API}${DEQUEUE}`, undefined]
  ])
})

for (const [code, refusal] of [
  ['PULL_REQUEST_ALREADY_QUEUED', 'already-queued'],
  ['PULL_REQUEST_QUEUE_REQUESTED', 'queue-requested'],
  ['PULL_REQUEST_LEAVING_QUEUE', 'leaving-queue'],
  ['PULL_REQUEST_NOT_QUEUEABLE', 'not-queueable'],
  ['PULL_REQUEST_NOT_QUEUED', 'not-queued'],
  ['PULL_REQUEST_NOT_FOUND', 'pull-request-not-found'],
  ['MERGE_QUEUE_DISABLED', 'no-merge-queue'],
  ['CONFIGURATION_INVALID', 'configuration-invalid'],
  ['SUBSCRIPTION_FEATURE_REQUIRED', 'quarantine-not-in-plan'],
  ['TEST_BRANCH_NOT_TRACKED', 'branch-not-tracked'],
  ['TEST_RESULTS_INGESTION_NOT_ENABLED', 'test-engine-not-set-up'],
  ['FLAKY_DETECTION_NOT_CONFIGURED', 'test-engine-not-set-up'],
  ['TEST_STATE_OVERLAP', 'already-quarantined'],
  ['TEST_ALREADY_QUARANTINED', 'already-quarantined'],
  ['TEST_NAME_GOES_BY_TOO_MANY_TESTS', 'ambiguous-test-name']
] as const)
  test(`queue relays ${code}`, async () => {
    const c = client([['POST', QUEUE, { status: 409, body: { detail: 'Refused.', error_code: code } }]])
    assert.deepEqual(await c.api.queue(ref418), refuse(refusal, 'Refused.'))
  })

test('a detail that echoes the token is dropped, even where the cut would leave part of it', async () => {
  for (const detail of ['bad token mut_test_0000', `${'d'.repeat(195)}mut_test_0000`]) {
    const c = client([['GET', '/user', { status: 400, body: { detail } }]])
    assert.deepEqual(await c.api.verify('mut_test_0000'), refuse('unknown'))
  }
})

const STATUS = '/repos/acme/api/merge-queue/status'
const LOGS = '/repos/acme/api/logs'
const emptyStatus = { batches: [], waiting_pull_requests: [] }

const leaveEvent = (number: number | null, metadata: Record<string, unknown> = {}) => ({
  received_at: '2026-12-30T09:59:50Z',
  pull_request: number,
  type: 'action.queue.leave',
  metadata: { reason: '', merged: false, dequeue_code: 'PR_DEQUEUED', batch_id: null, unsuccessful_checks: [], ...metadata }
})

const logPage = (number: number, next: string) => ({
  status: 200,
  body: { events: [leaveEvent(number)] },
  headers: { Link: `<${API}${LOGS}?cursor=0>; rel="prev", <${next}>; rel="next"` }
})

/** Page 1 links to a second page of the API; page 2 links away from it. */
const pagedLogs = () =>
  client([
    ['GET', `${LOGS}?cursor=2`, logPage(415, 'https://example.invalid/steal')],
    ['GET', LOGS, logPage(409, `${API}${LOGS}?cursor=2`)]
  ])

const endlessLogs = () => client([['GET', LOGS, logPage(409, `${API}${LOGS}?cursor=2`)]])

const wirePull = (number: number, title: string, login: string) => ({ number, title, url: `https://github.com/acme/api/pull/${number}`, author: { id: 1, login, avatar_url: null } })

test('the reading lists batched then waiting pull requests in order, whoever they are from, with position, checks and ETA', async () => {
  const c = client([['GET', STATUS, { status: 200, body: {
    batches: [{ id: 'b-1', estimated_merge_at: '2026-12-30T10:12:00Z', checks_summary: { passed: 45, total: 67, failed: 2 }, pull_requests: [wirePull(412, 'Evict stale cache entries', 'octo-dev'), { ...wirePull(420, 'Export to CSV', 'hubot'), estimated_merge_at: '2026-12-30T10:20:00Z' }] }],
    waiting_pull_requests: [wirePull(415, 'Bump deps', 'hubot')], pause: null } }]])
  assert.deepEqual(await c.api.read(repo), ok({ pause: null, forming: [], batches: [{ stage: 'unknown', checks: { passed: 45, total: 67, failed: 2 }, pullRequests: [412, 420], parts: [] }], places: [
    { entry: { number: 412, position: 1, checks: { passed: 45, total: 67 }, estimatedMergeAt: Date.parse('2026-12-30T10:12:00Z') }, title: 'Evict stale cache entries', url: 'https://github.com/acme/api/pull/412', author: 'octo-dev' },
    { entry: { number: 420, position: 2, checks: { passed: 45, total: 67 }, estimatedMergeAt: Date.parse('2026-12-30T10:20:00Z') }, title: 'Export to CSV', url: 'https://github.com/acme/api/pull/420', author: 'hubot' },
    { entry: { number: 415, position: 3, checks: null, estimatedMergeAt: null }, title: 'Bump deps', url: 'https://github.com/acme/api/pull/415', author: 'hubot' }] }))
})

test('a reading that names no title, address, author or batch is still understood', async () => {
  const c = client([['GET', STATUS, { status: 200, body: { batches: [{ estimated_merge_at: null, checks_summary: { passed: 1, total: 2 }, pull_requests: [{ number: 412 }] }], waiting_pull_requests: [] } }]])
  assert.deepEqual(await c.api.read(repo), ok({ pause: null, forming: [], batches: [{ stage: 'unknown', checks: { passed: 1, total: 2, failed: 0 }, pullRequests: [412], parts: [] }], places: [
    { entry: { number: 412, position: 1, checks: { passed: 1, total: 2 }, estimatedMergeAt: null }, title: '', url: 'https://github.com/acme/api/pull/412', author: '' }] }))
})

const wireBatch = (code: string, numbers: number[], sub_batches: unknown = null) =>
  ({ status: { code }, estimated_merge_at: null, checks_summary: { passed: 1, total: 4, failed: 0 }, pull_requests: numbers.map((number) => ({ number })), sub_batches })

test('a batch says what it is doing, whatever Mergify may add', async () => {
  const stages = [
    ['preparing', 'preparing'], ['running', 'testing'], ['bisecting', 'splitting'], ['waiting_for_merge', 'passed'], ['failed', 'failed'], ['merged', 'merged'],
    ['waiting_for_previous_batches', 'behind'], ['waiting_for_later_batch', 'needs-later'], ['waiting_for_requeue', 'retesting'], ['waiting_schedule', 'scheduled'],
    ['waiting_for_checks_slot', 'needs-slot'], ['frozen', 'frozen'], ['something_new', 'unknown'], ['constructor', 'unknown']
  ]
  const answer = await client([['GET', STATUS, { status: 200, body: { batches: stages.map(([code], index) => wireBatch(code, [index])), waiting_pull_requests: [] } }]]).api.read(repo)
  assert.deepEqual(answer.ok && answer.value.batches.map(({ stage }) => stage), stages.map(([, stage]) => stage))
})

test('a split batch holds its parts, whose pull requests keep one place in the queue', async () => {
  const split = wireBatch('bisecting', [412, 413, 414], [wireBatch('running', [412]), wireBatch('bisecting', [413, 414], [wireBatch('running', [413]), wireBatch('preparing', [414])])])
  const answer = await client([['GET', STATUS, { status: 200, body: { batches: [split], waiting_pull_requests: [] } }]]).api.read(repo)
  assert.ok(answer.ok)
  const checks = { passed: 1, total: 4, failed: 0 }
  const part = (stage: string, pullRequests: number[], parts: unknown[] = []) => ({ stage, checks, pullRequests, parts })
  assert.deepEqual(answer.value.batches, [part('splitting', [412, 413, 414], [part('testing', [412]), part('splitting', [413, 414], [part('testing', [413]), part('preparing', [414])])])])
  assert.deepEqual(answer.value.places.map(({ entry }) => [entry.number, entry.position]), [[412, 1], [413, 2], [414, 3]])
})

test('a pull request listed only in a part of a split batch is in the queue; a part that is over keeps nobody there', async () => {
  const split = wireBatch('bisecting', [412], [wireBatch('running', [412, 413]), wireBatch('failed', [414]), wireBatch('running', [412])])
  const body = { batches: [split], waiting_pull_requests: [{ number: 413 }, { number: 415 }], forming_batches: [{ pull_request_numbers: [413, 415], target_size: 3 }, { pull_request_numbers: [412], target_size: 3 }] }
  const answer = await client([['GET', STATUS, { status: 200, body }]]).api.read(repo)
  assert.ok(answer.ok)
  assert.deepEqual(answer.value.places.map(({ entry }) => [entry.number, entry.position]), [[412, 1], [413, 2], [415, 3]])
  assert.deepEqual(answer.value.batches.map(({ pullRequests, parts }) => [pullRequests, parts.map((part) => part.pullRequests)]), [[[412, 413], [[412, 413], [412]]]])
  assert.deepEqual(answer.value.forming.map(({ pullRequests }) => pullRequests), [[415]])
})

test('a batch that is filling says who is in it, how many it takes and when it starts at the latest', async () => {
  const forming_batches = [{ pull_request_numbers: [415, 416], target_size: 5, batch_max_start_at: '2026-12-30T10:05:00Z' }, { pull_request_numbers: [417], target_size: 2, batch_max_start_at: null }]
  const answer = await client([['GET', STATUS, { status: 200, body: { ...emptyStatus, forming_batches, waiting_pull_requests: [415, 416, 417].map((number) => ({ number })) } }]]).api.read(repo)
  assert.ok(answer.ok)
  assert.deepEqual(answer.value.forming, [{ pullRequests: [415, 416], target: 5, startsBy: Date.parse('2026-12-30T10:05:00Z') }, { pullRequests: [417], target: 2, startsBy: null }])
  assert.equal(answer.value.places.length, 3)
})

test('the reading says whether the queue is paused, and why', async () => {
  for (const [pause, expected] of [
    [{ paused: true, reason: 'Release in progress', paused_at: '2026-12-30T09:00:00Z' }, { reason: 'Release in progress' }],
    [{ paused: true }, { reason: null }],
    [{ paused: false, reason: 'Release in progress' }, null]
  ]) {
    const answer = await client([['GET', STATUS, { status: 200, body: { ...emptyStatus, pause } }]]).api.read(repo)
    assert.deepEqual(answer, ok({ places: [], batches: [], forming: [], pause: expected }))
  }
})

const JOURNAL = '/orgs/acme/repositories/api/merge-queue/merge-journal'
const commit = (merged_at: string, pull_requests: unknown[], origin = 'queue') => ({ sha: 'abc', ref: 'main', merged_at, origin, pull_requests })
const journalPull = (number: number) => ({ number, title: `Change ${number}`, html_url: `https://github.com/acme/api/pull/${number}`, author: { login: 'octo-dev', avatar_url: null } })
const journal = (commits: unknown[]) => client([['GET', JOURNAL, { status: 200, body: { size: commits.length, per_page: 10, refs: ['main'], commits } }]])

test('the latest merges come from one page of the journal, as many as asked for, without those the queue did not make', async () => {
  const c = journal([
    commit('2026-12-30T09:50:00Z', [journalPull(412), journalPull(413)]),
    commit('2026-12-30T09:40:00Z', [journalPull(411)], 'merge_action'),
    commit('2026-12-30T09:30:00Z', [journalPull(410)]),
    commit('2026-12-30T09:20:00Z', [journalPull(408)])
  ])
  const merge = (number: number, at: string) => ({ number, title: `Change ${number}`, url: `https://github.com/acme/api/pull/${number}`, author: 'octo-dev', at: Date.parse(at) })
  assert.deepEqual(await c.api.merges(repo, 3), ok([merge(412, '2026-12-30T09:50:00Z'), merge(413, '2026-12-30T09:50:00Z'), merge(410, '2026-12-30T09:30:00Z')]))
  assert.deepEqual(c.fetch.calls.map(({ url }) => url), [`${API}${JOURNAL}?per_page=6`])
})

test('a merge whose title, address or author Mergify no longer holds is still listed', async () => {
  const c = journal([commit('2026-12-30T09:50:00Z', [{ number: 412, title: null, html_url: null, author: null }])])
  assert.deepEqual(await c.api.merges(repo, 5), ok([{ number: 412, title: '', url: 'https://github.com/acme/api/pull/412', author: '', at: Date.parse('2026-12-30T09:50:00Z') }]))
})

test('a journal that is not the expected shape is unexpected-response', async () => {
  for (const commits of [undefined, [{ pull_requests: [] }], [commit('soon', [])]]) {
    const c = client([['GET', JOURNAL, { status: 200, body: { commits } }]])
    assert.deepEqual(await c.api.merges(repo, 5), refuse('unexpected-response'))
  }
})

test('an empty queue reads cleanly', async () => {
  assert.deepEqual(await client([['GET', STATUS, { status: 200, body: emptyStatus }]]).api.read(repo), ok({ places: [], batches: [], forming: [], pause: null }))
})

test('a 404 on the status means no Mergify queue', async () => {
  assert.deepEqual(await client([['GET', STATUS, { status: 404, body: { detail: 'Not found' } }]]).api.read(repo), refuse('no-merge-queue', 'Not found'))
})

test('a status body missing a required field is unexpected-response', async () => {
  const unreadableEta = { batches: [], waiting_pull_requests: [{ number: 412, estimated_merge_at: 'soon' }] }
  for (const body of [{ batches: [] }, { batches: [{ pull_requests: [{ number: '412' }] }], waiting_pull_requests: [] }, unreadableEta])
    assert.deepEqual(await client([['GET', STATUS, { status: 200, body }]]).api.read(repo), refuse('unexpected-response'))
})

test('departures are asked for by event type with an explicit received_from', async () => {
  const c = client([['GET', LOGS, { status: 200, body: { events: [] } }]])
  await c.api.departuresSince(repo, Date.parse('2026-12-29T09:00:00Z'))
  assert.equal(c.fetch.calls[0].url, 'https://api.mergify.com/v1/repos/acme/api/logs?event_type=action.queue.leave&received_from=2026-12-29T09%3A00%3A00.000Z&per_page=100')
})

test('a leave event maps to a departure; events without a pull request are skipped', async () => {
  const c = client([['GET', LOGS, { status: 200, body: { events: [
    leaveEvent(409, { reason: 'The check `ci / test` failed', dequeue_code: 'CHECKS_FAILED', batch_id: 'b-1', unsuccessful_checks: [{ name: 'ci / test' }] }),
    leaveEvent(null)] } }]])
  assert.deepEqual(await c.api.departuresSince(repo, 0), ok([{ number: 409, at: Date.parse('2026-12-30T09:59:50Z'), merged: false, checksFailed: true, reason: 'The check `ci / test` failed', batchId: 'b-1', failedChecks: ['ci / test'] }]))
})

test('of the dequeue codes, known or not, only CHECKS_FAILED says that checks failed', async () => {
  const codes = ['CHECKS_FAILED', 'CHECKS_TIMEOUT', 'CONFLICT_WITH_BASE_BRANCH', 'PR_MANUALLY_DEQUEUED', 'SOMETHING_NEW']
  const c = client([['GET', LOGS, { status: 200, body: { events: codes.map((dequeue_code) => leaveEvent(409, { dequeue_code })) } }]])
  const departures = await c.api.departuresSince(repo, 0)
  assert.deepEqual(departures.ok && departures.value.map(({ checksFailed }) => checksFailed), [true, false, false, false, false])
})

test('a log body that is not the expected shape is unexpected-response', async () => {
  for (const body of [{}, { events: [{ pull_request: 409 }] }, { events: [{ ...leaveEvent(409), received_at: 'soon' }] }])
    assert.deepEqual(await client([['GET', LOGS, { status: 200, body }]]).api.departuresSince(repo, 0), refuse('unexpected-response'))
})

test('pages are followed through the Link header, on the Mergify host only, for at most five pages', async () => {
  const c = pagedLogs()
  const r = await c.api.departuresSince(repo, 0)
  assert.deepEqual(r.ok && r.value.map((x) => x.number), [409, 415])
  assert.deepEqual(c.fetch.calls.map((x) => new URL(x.url).host), ['api.mergify.com', 'api.mergify.com'])
  assert.equal(c.fetch.calls[1].url, `${API}${LOGS}?cursor=2`)
  const endless = endlessLogs()
  await endless.api.departuresSince(repo, 0)
  assert.equal(endless.fetch.calls.length, 5)
})

test('owner and repository names are path-encoded', async () => {
  const c = client([['GET', '/repos/', { status: 200, body: emptyStatus }]])
  await c.api.read({ owner: 'ac me', name: 'a/pi' })
  assert.equal(c.fetch.calls[0].url, 'https://api.mergify.com/v1/repos/ac%20me/a%2Fpi/merge-queue/status')
})

const SEARCH = '/ci/acme/repositories/api/search/tests'
const TEST_STATES = '/ci/acme/repositories/api/test-states'
const BATCH = '/ci/acme/repositories/api/test-selection/batches/b-1/failure-first'
const FAILURES = '/ci/acme/repositories/api/tests/t-1/failures'

const testRow = (test_id: string, over: Record<string, unknown> = {}) => ({
  test_id,
  test_name: 'test_login_timeout',
  state: null,
  health_status: 'flaky',
  failed_executions_impact: 'low',
  ...over
})

const testPage = (rows: unknown[], next?: string) => ({
  status: 200,
  body: { tests: rows },
  headers: next === undefined ? undefined : { Link: `<${API}${SEARCH}?cursor=${next}>; rel="next"` }
})

const endlessTests = () => client([['GET', SEARCH, testPage([testRow('t-1')], '2')]])

test('the backlog asks for flaky and broken tests and merges the rows of one test', async () => {
  const c = client([['GET', SEARCH, { status: 200, body: { tests: [
    { test_id: 't-1', test_name: 'test_login_timeout', state: null, health_status: 'flaky', failed_executions_impact: 'low' },
    { test_id: 't-1', test_name: 'test_login_timeout', state: 'quarantined', health_status: 'flaky', failed_executions_impact: 'high' },
    { test_id: 't-3', test_name: 'test_invoice_totals', state: 'skipped', health_status: 'broken', failed_executions_impact: null }] } }]])
  assert.deepEqual(await c.api.backlog(repo), ok({ truncated: false, tests: [
    { testId: 't-1', name: 'test_login_timeout', health: 'flaky', impact: 'high', quarantined: true },
    { testId: 't-3', name: 'test_invoice_totals', health: 'broken', impact: null, quarantined: false }] }))
  assert.equal(c.fetch.calls[0].url, 'https://api.mergify.com/v1/ci/acme/repositories/api/search/tests?health_status=flaky&health_status=broken&per_page=100')
})

test('the backlog stops after two pages and says it is truncated', async () => {
  const c = endlessTests()
  const r = await c.api.backlog(repo)
  assert.equal(r.ok && r.value.truncated, true)
  assert.equal(c.fetch.calls.length, 2)
})

test('the backlog asks for no more rows than the limit the port states', async () => {
  const c = endlessTests()
  await c.api.backlog(repo)
  const asked = c.fetch.calls.map((call) => Number(new URL(call.url).searchParams.get('per_page')))
  assert.equal(asked[0] * asked.length, BACKLOG_LIMIT)
})

test('verdicts ask by name, encoding awkward names', async () => {
  const c = client([['GET', SEARCH, { status: 200, body: { tests: [] } }]])
  await c.api.verdicts(repo, ['tests/auth/test_login.py::TestLogin::test_timeout[chrome 120]', 'a&b=c'])
  assert.equal(c.fetch.calls[0].url, 'https://api.mergify.com/v1/ci/acme/repositories/api/search/tests?test_name=tests%2Fauth%2Ftest_login.py%3A%3ATestLogin%3A%3Atest_timeout%5Bchrome%20120%5D&test_name=a%26b%3Dc&per_page=100')
})

test('verdicts follow the next page and merge the rows of one test across pages', async () => {
  const c = client([
    ['GET', `${SEARCH}?cursor=2`, testPage([testRow('t-1', { health_status: 'broken' })])],
    ['GET', SEARCH, testPage([testRow('t-1')], '2')]
  ])
  assert.deepEqual(
    await c.api.verdicts(repo, ['test_login_timeout']),
    ok([{ testId: 't-1', name: 'test_login_timeout', health: 'broken', impact: 'low', quarantined: false }])
  )
})

test('verdicts that run past twenty pages are refused, never answered in part', async () => {
  const c = endlessTests()
  assert.deepEqual(await c.api.verdicts(repo, ['test_login_timeout']), refuse('unexpected-response'))
  assert.equal(c.fetch.calls.length, 20)
})

const longName = (index: number) => `test_${String(index).padStart(2, '0')}::`.padEnd(300, ' x')
const longNames = Array.from({ length: 50 }, (_, index) => longName(index))
const askedNames = (url: string) => new URL(url).searchParams.getAll('test_name')
/** The batch that begins with `name` gets `answer`; a later route answers the others. */
const batchStartingWith = (name: string, answer: ReturnType<typeof testPage>) =>
  ['GET', `${SEARCH}?test_name=${encodeURIComponent(name)}&`, answer] as const

test('a long list of names goes out in several requests of bounded length, merged as one answer', async () => {
  const c = client([
    batchStartingWith(longName(0), testPage([testRow('t-1')])),
    ['GET', SEARCH, testPage([testRow('t-1', { health_status: 'broken' })])]
  ])
  assert.deepEqual(
    await c.api.verdicts(repo, longNames),
    ok([{ testId: 't-1', name: 'test_login_timeout', health: 'broken', impact: 'low', quarantined: false }])
  )
  assert.equal(c.fetch.calls.length > 1, true)
  assert.equal(c.fetch.calls.every(({ url }) => url.length <= 6000), true)
  assert.deepEqual(c.fetch.calls.flatMap(({ url }) => askedNames(url)), longNames)
})

test('the length that is bounded is the one sent, in which an apostrophe takes three characters', async () => {
  const c = client([['GET', SEARCH, testPage([])]])
  const names = Array.from({ length: 50 }, (_, index) => `test_${index}`.padEnd(300, "'"))
  await c.api.verdicts(repo, names)
  const sent = c.fetch.calls.map(({ url }) => new URL(url).href)
  assert.deepEqual(sent.filter((href) => href.length > 6000), [])
  assert.deepEqual(sent.flatMap(askedNames), names)
})

test('a name that is not well-formed Unicode is asked for with a replacement character', async () => {
  const c = client([['GET', SEARCH, testPage([])]])
  assert.deepEqual(await c.api.verdicts(repo, ['test_\ud800_login']), ok([]))
  assert.deepEqual(c.fetch.calls.flatMap(({ url }) => askedNames(url)), ['test_\ufffd_login'])
})

test('one refused batch of names refuses all the verdicts', async () => {
  const c = client([
    batchStartingWith(longName(0), testPage([testRow('t-1')])),
    ['GET', SEARCH, { status: 500 }]
  ])
  assert.deepEqual(await c.api.verdicts(repo, longNames), refuse('unavailable'))
})

test('a name too long for the URL limit still goes out, alone', async () => {
  const c = client([['GET', SEARCH, testPage([])]])
  const tooLong = 'x'.repeat(7000)
  await c.api.verdicts(repo, ['test_login_timeout', tooLong, 'test_export_pagination'])
  assert.deepEqual(
    c.fetch.calls.map(({ url }) => askedNames(url)),
    [['test_login_timeout'], [tooLong], ['test_export_pagination']]
  )
})

test('a few short names are one request', async () => {
  const c = client([['GET', SEARCH, testPage([])]])
  await c.api.verdicts(repo, ['test_login_timeout', 'test_export_pagination', 'test_invoice_totals'])
  assert.equal(c.fetch.calls.length, 1)
})

test('verdicts for no names make no request', async () => {
  const c = client([])
  assert.deepEqual(await c.api.verdicts(repo, []), ok([]))
  assert.equal(c.fetch.calls.length, 0)
})

test('a test row with a missing field, or a health or impact outside the known sets, is unexpected-response', async () => {
  for (const row of [
    testRow('t-1', { health_status: 'sleepy' }),
    testRow('t-1', { failed_executions_impact: 'huge' }),
    testRow('t-1', { test_name: 7 }),
    testRow('t-1', { state: undefined })
  ]) {
    const c = client([['GET', SEARCH, testPage([row])]])
    assert.deepEqual(await c.api.backlog(repo), refuse('unexpected-response'))
  }
})

test('failed tests of a batch are flattened, de-duplicated and capped at 50', async () => {
  const c = client([['GET', BATCH, { status: 200, body: { failed_jobs: [{ failing_tests: ['test_login_timeout', 'test_a'] }, { failing_tests: ['test_login_timeout', ...Array.from({ length: 60 }, (_, i) => `t${i}`)] }] } }]])
  const r = await c.api.failedTests(repo, 'b-1')
  assert.equal(r.ok && r.value.length, 50)
  assert.deepEqual(r.ok && r.value.slice(0, 3), ['test_login_timeout', 'test_a', 't0'])
})

test('failure samples map type, message and count', async () => {
  const c = client([['GET', FAILURES, { status: 200, body: { failures: [{ id: 'f-1', exception_type: 'TimeoutError', exception_message: 'login took 31s', failure_count: 14 }] } }]])
  assert.deepEqual(await c.api.failures(repo, 't-1'), ok([{ exceptionType: 'TimeoutError', message: 'login took 31s', count: 14 }]))
})

test('batch and test ids are path-encoded', async () => {
  const c = client([['GET', '/ci/', { status: 200, body: { failed_jobs: [], failures: [] } }]])
  await c.api.failedTests(repo, 'b/1')
  await c.api.failures(repo, 't?1')
  assert.deepEqual(c.fetch.calls.map((x) => x.url), [
    `${API}/ci/acme/repositories/api/test-selection/batches/b%2F1/failure-first`,
    `${API}/ci/acme/repositories/api/tests/t%3F1/failures`
  ])
})

test('a failed-tests or failure-samples body that is not the expected shape is unexpected-response', async () => {
  for (const body of [{}, { failed_jobs: [{ failing_tests: [7] }] }])
    assert.deepEqual(await client([['GET', BATCH, { status: 200, body }]]).api.failedTests(repo, 'b-1'), refuse('unexpected-response'))
  for (const body of [{}, { failures: [{ exception_type: 'TimeoutError' }] }])
    assert.deepEqual(await client([['GET', FAILURES, { status: 200, body }]]).api.failures(repo, 't-1'), refuse('unexpected-response'))
})

test('quarantine always sets auto-unquarantine and sends the reason', async () => {
  const c = client([['POST', TEST_STATES, { status: 201, body: { id: 's-1' } }]])
  assert.deepEqual(await c.api.quarantine(repo, 'test_login_timeout', 'Quarantined from the Mergify plugin for Orca.'), ok(undefined))
  assert.deepEqual(JSON.parse(c.fetch.calls[0].body ?? ''), { state: 'quarantined', test_name: 'test_login_timeout', reason: 'Quarantined from the Mergify plugin for Orca.', unquarantine_when_healthy: true })
  assert.equal(c.fetch.calls[0].headers['Content-Type'], 'application/json')
})

for (const [status, code, refusal] of [
  [402, 'SUBSCRIPTION_FEATURE_REQUIRED', 'quarantine-not-in-plan'],
  [403, 'REPOSITORY_WRITE_ROLE_REQUIRED', 'write-role-required'],
  [409, 'TEST_STATE_OVERLAP', 'already-quarantined'],
  [422, 'TEST_NAME_GOES_BY_TOO_MANY_TESTS', 'ambiguous-test-name']
] as const)
  test(`quarantine relays ${code}`, async () => {
    const c = client([['POST', TEST_STATES, { status, body: { detail: 'No.', error_code: code } }]])
    assert.deepEqual(await c.api.quarantine(repo, 'test_login_timeout', 'r'), refuse(refusal, 'No.'))
  })

test('the three empty states are told apart on a Test Engine read', async () => {
  const one = (status: number, body: unknown) => client([['GET', SEARCH, { status, body }]]).api.backlog(repo)
  assert.deepEqual(await one(402, { detail: 'Plan.', error_code: 'SUBSCRIPTION_FEATURE_REQUIRED' }), refuse('quarantine-not-in-plan', 'Plan.'))
  assert.deepEqual(await one(404, { detail: 'Not found' }), refuse('test-engine-not-set-up', 'Not found'))
  assert.deepEqual(await one(422, { detail: 'Branch.', error_code: 'TEST_BRANCH_NOT_TRACKED' }), refuse('branch-not-tracked', 'Branch.'))
})

test('a 404 with no error_code means Test Engine is not set up, on every Test Engine endpoint', async () => {
  const c = client([
    ['GET', '/ci/', { status: 404, body: { detail: 'Not found' } }],
    ['POST', '/ci/', { status: 404, body: { detail: 'Not found' } }]
  ])
  for (const answer of [
    await c.api.verdicts(repo, ['test_login_timeout']),
    await c.api.failedTests(repo, 'b-1'),
    await c.api.failures(repo, 't-1'),
    await c.api.quarantine(repo, 'test_login_timeout', 'r')
  ])
    assert.deepEqual(answer, refuse('test-engine-not-set-up', 'Not found'))
})

const TEST = '/ci/acme/repositories/api/tests/t-1'
const HEALTHY = '/ci/acme/repositories/api/tests/stats/healthy_tests'
const placed = { pipeline_name: 'CI', job_name: 'unit', health_status_started_at: null }
const wireQuarantine = {
  id: 'q-1', test_id: 't-1', test_name: 'test_login_timeout', state: 'quarantined', health_status: null, source: 'auto', reason: 'Flaky',
  created_at: '2026-12-20T00:00:00Z', unquarantine_when_healthy: true, branch_name: 'main', pipeline_name: null, job_name: null
}
const wireProfile = {
  failure_ratio: 0.006, success_ratio: 0.994, last_failure_at: '2026-12-31T02:25:46Z', last_success_at: null, test_filepath: 'tests/audit.spec.ts',
  test_function_name: 'opens the details', test_framework: 'playwright', test_framework_version: '1.66.1', test_programming_language: 'nodejs'
}
const wireChange = { at: '2026-12-31T02:25:46Z', health_status: 'flaky', exception_type: 'Error', pull_request: { id: 1, number: 580, title: 'Regenerate the release notes', user: { login: 'mona' } } }
const wireFailure = { id: 'f-1', exception_type: 'TimeoutError', exception_message: 'login took 31s', failure_count: 14, last_failure_at: '2026-12-31T02:25:46Z' }
const profile = {
  failureRate: 0.006, successRate: 0.994, lastFailureAt: Date.parse('2026-12-31T02:25:46Z'), lastSuccessAt: null, file: 'tests/audit.spec.ts',
  functionName: 'opens the details', framework: 'playwright', frameworkVersion: '1.66.1', language: 'nodejs'
}
const answered = (body: unknown) => ({ status: 200, body })
const down = { status: 500, body: { detail: 'Down.' } }

test('tests are read by health, one reading for each row', async () => {
  const row = testRow('t-1', { pipeline_name: 'Nightly', job_name: 'e2e', state: 'quarantined', health_status_started_at: '2026-12-31T02:00:00Z' })
  const c = client([['GET', SEARCH, testPage([row])]])
  assert.deepEqual(await c.api.tests(repo, { healths: ['flaky', 'broken'] }), ok({ truncated: false, readings: [
    { testId: 't-1', name: 'test_login_timeout', health: 'flaky', impact: 'low', since: Date.parse('2026-12-31T02:00:00Z'), place: { pipeline: 'Nightly', job: 'e2e' }, state: 'quarantined' }
  ] }))
  assert.equal(c.fetch.calls[0].url, `${API}${SEARCH}?health_status=flaky&health_status=broken&per_page=100`)
})

test('a state other than the two there are reads as none; more rows than the limit are cut and told', async () => {
  const c = client([['GET', SEARCH, testPage([testRow('t-1', { ...placed, state: 'paused' })], '2')]])
  const answer = await c.api.tests(repo, { healths: ['dormant'] })
  assert.deepEqual(answer.ok && [answer.value.truncated, answer.value.readings[0].state], [true, null])
  assert.equal(c.fetch.calls.length, BACKLOG_LIMIT / 100)
})

test('a name is asked for as it is, and what a pattern in it matched besides is dropped', async () => {
  const c = client([['GET', SEARCH, testPage([testRow('t-1', { ...placed, test_name: 'test_a*' }), testRow('t-2', { ...placed, test_name: 'test_ab' })])]])
  const answer = await c.api.tests(repo, { name: 'test_a*' })
  assert.deepEqual(answer.ok && answer.value.readings.map(({ testId }) => testId), ['t-1'])
  assert.equal(c.fetch.calls[0].url, `${API}${SEARCH}?test_name=test_a*&per_page=100`)
})

test('quarantines keep their scope, source and reason', async () => {
  const c = client([['GET', TEST_STATES, answered({ test_states: [wireQuarantine] })]])
  assert.deepEqual(await c.api.quarantines(repo), ok({ truncated: false, quarantines: [
    { id: 'q-1', testId: 't-1', name: 'test_login_timeout', health: null, byHand: false, reason: 'Flaky', at: Date.parse('2026-12-20T00:00:00Z'), endsWhenHealthy: true, branch: 'main', pipeline: null, job: null }
  ] }))
  assert.equal(c.fetch.calls[0].url, `${API}${TEST_STATES}?state=quarantined&per_page=100`)
})

test('the healthy ones are counted', async () => {
  const c = client([['GET', HEALTHY, answered({ stat: 'healthy_tests', value: 1284, value_over_time: [] })]])
  assert.deepEqual(await c.api.healthyCount(repo), ok(1284))
})

test('the facts of a test are its profile, the changes of its health and its failures', async () => {
  const c = client([['GET', `${TEST}/health-transitions`, answered({ transitions: [wireChange, { ...wireChange, exception_type: null, pull_request: null }] })], ['GET', `${TEST}/failures`, answered({ failures: [wireFailure] })], ['GET', TEST, answered(wireProfile)]])
  const at = Date.parse('2026-12-31T02:25:46Z')
  assert.deepEqual(await c.api.facts(repo, 't-1'), ok({
    profile,
    changes: [{ at, health: 'flaky', exceptionType: 'Error', pullRequest: { number: 580, title: 'Regenerate the release notes' } }, { at, health: 'flaky', exceptionType: null, pullRequest: null }],
    failures: [{ exceptionType: 'TimeoutError', message: 'login took 31s', count: 14, lastAt: at }]
  }))
  assert.deepEqual(c.fetch.calls.map(({ url }) => url).sort(), [`${API}${TEST}`, `${API}${TEST}/failures`, `${API}${TEST}/health-transitions?window=90d`])
})

test('what Mergify will not tell of a test is left out; only when it tells nothing is that refused', async () => {
  const onlyProfile = client([['GET', `${TEST}/`, down], ['GET', TEST, answered(wireProfile)]])
  assert.deepEqual(await onlyProfile.api.facts(repo, 't-1'), ok({ profile, changes: [], failures: [] }))
  const onlyFailures = client([['GET', `${TEST}/failures`, answered({ failures: [wireFailure] })], ['GET', TEST, down]])
  const answer = await onlyFailures.api.facts(repo, 't-1')
  assert.deepEqual(answer.ok && [answer.value.profile, answer.value.changes, answer.value.failures.length], [null, [], 1])
  assert.deepEqual(await client([['GET', TEST, down]]).api.facts(repo, 't-1'), refuse('unavailable', 'Down.'))
})

test('lifting deletes the quarantine by its id; one that is gone is lifted already', async () => {
  const c = client([['DELETE', TEST_STATES, { status: 204 }]])
  assert.deepEqual(await c.api.lift(repo, 'q/1'), ok(undefined))
  assert.deepEqual([c.fetch.calls[0].method, c.fetch.calls[0].url], ['DELETE', `${API}${TEST_STATES}/q%2F1`])
  assert.deepEqual(await client([['DELETE', TEST_STATES, { status: 404, body: { detail: 'Not found' } }]]).api.lift(repo, 'q-1'), ok(undefined))
  const denied = client([['DELETE', TEST_STATES, { status: 403, body: { detail: 'Role.', error_code: 'REPOSITORY_WRITE_ROLE_REQUIRED' } }]])
  assert.deepEqual(await denied.api.lift(repo, 'q-1'), refuse('write-role-required', 'Role.'))
})

test('a plan without quarantine refuses the quarantines and the healthy count as such', async () => {
  const c = client([['GET', '/ci/', { status: 402, body: { detail: 'Plan.', error_code: 'SUBSCRIPTION_FEATURE_REQUIRED' } }]])
  for (const answer of [await c.api.quarantines(repo), await c.api.healthyCount(repo)]) assert.deepEqual(answer, refuse('quarantine-not-in-plan', 'Plan.'))
})

test('answers about tests that are not of the expected shape are unexpected-response', async () => {
  const c = (body: unknown) => client([['GET', '/ci/', answered(body)]]).api
  for (const body of [{}, { tests: [testRow('t-1', { ...placed, job_name: undefined })] }]) assert.deepEqual(await c(body).tests(repo, { healths: ['flaky'] }), refuse('unexpected-response'))
  for (const body of [{}, { test_states: [{ ...wireQuarantine, created_at: 'soon' }] }]) assert.deepEqual(await c(body).quarantines(repo), refuse('unexpected-response'))
  assert.deepEqual(await c({ value: '1284' }).healthyCount(repo), refuse('unexpected-response'))
  assert.deepEqual(await c({}).facts(repo, 't-1'), refuse('unexpected-response'))
})

const UNQUEUED = '/repos/acme/api/merge-queue/unqueued-pulls'
const unqueuedPage = (pulls: [number, string][], next?: string) => ({
  status: 200, body: { pull_requests: pulls.map(([number, state]) => ({ number, state, title: 'x' })) }, headers: next ? { Link: `<${next}>; rel="next"` } : undefined
})

test('those nobody has queued are read for a base branch, ready or waiting for the conditions', async () => {
  const c = client([['GET', UNQUEUED, unqueuedPage([[418, 'ready'], [421, 'waiting_for_conditions']])]])
  assert.deepEqual(await c.api.unqueued(repo, 'release/1 & 2'), ok(new Map([[418, 'ready'], [421, 'waiting']])))
  const asked = new URL(c.fetch.calls[0].url).searchParams
  assert.deepEqual([asked.get('branch'), asked.get('per_page')], ['release/1 & 2', '100'])
})

test('of too many of them only the first pages are read', async () => {
  const c = client([['GET', UNQUEUED, unqueuedPage([[418, 'ready']], `${API}${UNQUEUED}?cursor=2`)]])
  const answer = await c.api.unqueued(repo, 'main')
  assert.deepEqual(answer, ok(new Map([[418, 'ready']])))
  assert.equal(c.fetch.calls.length, 3)
})
