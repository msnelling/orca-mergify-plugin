import { assert, test } from 'orca/testing'
import { ok, type Refusal, refuse, type Result } from '../application/ports.ts'
import { type FakeRoute, fakeFetch } from './fake-fetch.ts'
import { createMergifyClient } from './mergify-http.ts'

const API = 'https://api.mergify.com/v1'
const QUEUE = '/repos/acme/api/merge-queue/pull/418/queue'
const DEQUEUE = '/repos/acme/api/merge-queue/pull/418/dequeue'
const ref418 = { repository: { owner: 'acme', name: 'api' }, number: 418 }
const octoDev = { status: 200, body: { id: 1, login: 'octo-dev' } }

function client(routes: readonly FakeRoute[], token: string | null = 'mut_test_0000') {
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
  const c = client([['GET', '/user', octoDev]], 'mut_old_0000')
  await c.api.verify('mut_test_0000')
  assert.equal(c.fetch.calls[0].headers.Authorization, 'Bearer mut_test_0000')
})

for (const status of [401, 403])
  test(`verify takes a ${status} as the answer, without asking again`, async () => {
    const c = client([['GET', '/user', { status, body: { detail: 'Refused.' } }]])
    assert.deepEqual(await c.api.verify('mut_test_0000'), refuse('credential-rejected'))
    assert.equal(c.fetch.calls.length, 1)
  })

test('with no stored token nothing is sent', async () => {
  const c = client([], null)
  assert.deepEqual(await c.api.dequeue(ref418), refuse('not-connected'))
  assert.equal(c.fetch.calls.length, 0)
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

const repo = ref418.repository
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

test('the reading lists batched then waiting pull requests in order, with position, the one ahead, checks and ETA', async () => {
  const c = client([['GET', STATUS, { status: 200, body: {
    batches: [{ estimated_merge_at: '2026-12-30T10:12:00Z', checks_summary: { passed: 45, total: 67, failed: 0 }, pull_requests: [{ number: 412 }, { number: 420, estimated_merge_at: '2026-12-30T10:20:00Z' }] }],
    waiting_pull_requests: [{ number: 415 }], pause: { paused: true } } }]])
  assert.deepEqual(await c.api.read(repo), ok({ paused: true, entries: [
    { number: 412, position: 1, ahead: null, checks: { passed: 45, total: 67 }, estimatedMergeAt: Date.parse('2026-12-30T10:12:00Z') },
    { number: 420, position: 2, ahead: 412, checks: { passed: 45, total: 67 }, estimatedMergeAt: Date.parse('2026-12-30T10:20:00Z') },
    { number: 415, position: 3, ahead: 420, checks: null, estimatedMergeAt: null }] }))
})

test('an empty queue and an absent pause read cleanly', async () => {
  assert.deepEqual(await client([['GET', STATUS, { status: 200, body: emptyStatus }]]).api.read(repo), ok({ entries: [], paused: false }))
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

test('a leave event maps to a departure; events without a pull request are skipped; an unknown dequeue code is kept as is', async () => {
  const c = client([['GET', LOGS, { status: 200, body: { events: [
    leaveEvent(409, { reason: 'The check `ci / test` failed', dequeue_code: 'SOMETHING_NEW', batch_id: 'b-1', unsuccessful_checks: [{ name: 'ci / test' }] }),
    leaveEvent(null)] } }]])
  assert.deepEqual(await c.api.departuresSince(repo, 0), ok([{ number: 409, at: Date.parse('2026-12-30T09:59:50Z'), merged: false, code: 'SOMETHING_NEW', reason: 'The check `ci / test` failed', batchId: 'b-1', failedChecks: ['ci / test'] }]))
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
