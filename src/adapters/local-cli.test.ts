/// <reference lib="es2024.promise" />
import { assert, test } from 'orca/testing'
import { fakeClock } from '../application/fakes.ts'
import { ok, type Refusal, type RefusalCode, type Result } from '../application/ports.ts'
import { answered, type ExecScript, fakeExec } from './fake-exec.ts'
import { createLocalCli } from './local-cli.ts'
import { type ExecResult, ExecTimeoutError, ProgramMissingError } from './node-exec.ts'

const FIELDS = 'number,state,isDraft,headRefName,url,title,updatedAt,baseRefName'
const VIEW_412 = ['pr', 'view', '--json', `${FIELDS},statusCheckRollup`, '--']
const PR_412 = {
  number: 412,
  state: 'OPEN',
  isDraft: false,
  headRefName: 'fix/cache-eviction',
  url: 'https://github.com/acme/api/pull/412',
  title: 'Evict stale cache entries',
  updatedAt: '2026-12-30T09:00:00Z',
  baseRefName: 'main',
  statusCheckRollup: []
}
const REPO = { nameWithOwner: 'acme/api', defaultBranchRef: { name: 'main' } }

const failed = (exitCode: number, stderr = ''): ExecResult => ({ exitCode, stdout: '', stderr })
/** The branch asked for is the last argument of `gh pr view`, and the answer is about it. */
const prOk: ExecScript = (_file, args) => answered(args[0] === 'repo' ? REPO : { ...PR_412, headRefName: args.at(-1) })
const throwing = (error: Error): ExecScript => () => {
  throw error
}

const refusedBy = (program: Refusal['program'], code: RefusalCode): Result<never> => ({ ok: false, refusal: { code, detail: null, program } })

function cli(script: ExecScript) {
  const exec = fakeExec(script)
  const clock = fakeClock()
  return { cli: createLocalCli({ execFile: exec, clock }), exec, clock }
}

function foundValue<T>(result: Result<T | null>): T {
  assert.equal(result.ok, true)
  return (result as { value: T }).value
}

test('repository identity and default branch come from one gh call in the workspace path', async () => {
  const x = cli(() => answered(REPO))
  assert.deepEqual(await x.cli.repository('/work/api'), ok({ repository: { owner: 'acme', name: 'api' }, defaultBranch: 'main' }))
  assert.deepEqual(x.exec.calls, [
    { file: 'gh', args: ['repo', 'view', '--json', 'nameWithOwner,defaultBranchRef'], options: { cwd: '/work/api', timeoutMs: 15_000 } }
  ])
})

test('an empty or absent default branch is an empty string', async () => {
  for (const defaultBranchRef of [{ name: '' }, null]) {
    const x = cli(() => answered({ nameWithOwner: 'acme/api', defaultBranchRef }))
    assert.equal(foundValue(await x.cli.repository('/work/api')).defaultBranch, '')
  }
})

test('a folder gh cannot resolve to a GitHub repository is null, not a refusal', async () => {
  assert.deepEqual(await cli(() => failed(1, 'no git remotes found')).cli.repository('/work/notes'), ok(null))
})

test('a folder outside git, or with no remote on GitHub, is null', async () => {
  const messages = [
    'failed to run git: fatal: not a git repository (or any of the parent directories): .git',
    'none of the git remotes configured for this repository point to a known GitHub host. To tell gh about a new GitHub host, please use `gh auth login`',
    'none of the git remotes configured for this repository correspond to the GH_HOST environment variable. Try adding a matching remote or unset the variable.'
  ]
  for (const stderr of messages) assert.deepEqual(await cli(() => failed(1, stderr)).cli.repository('/work/notes'), ok(null))
})

test('any other repository failure is refused and asked again', async () => {
  const x = cli(() => failed(1, 'HTTP 502'))
  assert.deepEqual(await x.cli.repository('/w'), refusedBy('gh', 'unknown'))
  assert.deepEqual(await x.cli.repository('/w'), refusedBy('gh', 'unknown'))
  assert.equal(x.exec.calls.length, 2)
})

test('a repository lookup is refused when gh is logged out, missing, too slow or cannot be run', async () => {
  assert.deepEqual(await cli(() => failed(4)).cli.repository('/w'), refusedBy('gh', 'cli-not-logged-in'))
  assert.deepEqual(await cli(throwing(new ProgramMissingError())).cli.repository('/w'), refusedBy('gh', 'cli-missing'))
  assert.deepEqual(await cli(throwing(new ExecTimeoutError())).cli.repository('/w'), refusedBy('gh', 'unavailable'))
  assert.deepEqual(await cli(throwing(new Error('the program could not be run'))).cli.repository('/w'), refusedBy('gh', 'unknown'))
})

test('repository output that is not the expected JSON is unexpected-response', async () => {
  const outputs = ['', 'not json', 'null', '{"nameWithOwner":"acme"}', '{"nameWithOwner":"acme/api","defaultBranchRef":{}}']
  for (const stdout of outputs)
    assert.deepEqual(await cli(() => answered(stdout)).cli.repository('/w'), refusedBy('gh', 'unexpected-response'))
})

test('a pull request is resolved by branch with its state', async () => {
  const x = cli(() => answered(PR_412))
  assert.deepEqual(
    await x.cli.pullRequest('/work/api-cache', 'fix/cache-eviction'),
    ok({
      number: 412,
      state: 'open',
      headBranch: 'fix/cache-eviction',
      url: 'https://github.com/acme/api/pull/412',
      title: 'Evict stale cache entries',
      updatedAt: Date.parse('2026-12-30T09:00:00Z'),
      checks: { passed: 0, failed: 0, running: 0 },
      base: 'main'
    })
  )
  assert.deepEqual(x.exec.calls, [
    { file: 'gh', args: [...VIEW_412, 'fix/cache-eviction'], options: { cwd: '/work/api-cache', timeoutMs: 15_000 } }
  ])
})

for (const [state, isDraft, expected] of [['OPEN', true, 'draft'], ['MERGED', false, 'merged'], ['CLOSED', false, 'closed']] as const)
  test(`gh state ${state}${isDraft ? ' draft' : ''} is ${expected}`, async () => {
    const x = cli(() => answered({ ...PR_412, state, isDraft }))
    assert.equal(foundValue(await x.cli.pullRequest('/work/api-cache', 'fix/cache-eviction')).state, expected)
  })

const run = (name: string, conclusion: string | null, over: Record<string, unknown> = {}) => ({
  __typename: 'CheckRun', name, workflowName: 'ci', status: conclusion === null ? 'IN_PROGRESS' : 'COMPLETED', conclusion: conclusion ?? '', startedAt: '2026-12-30T09:00:00Z', ...over
})
const context = (name: string, state: string) => ({ __typename: 'StatusContext', context: name, state, startedAt: '2026-12-30T09:00:00Z' })

async function checksOf(statusCheckRollup: unknown) {
  return foundValue(await cli(() => answered({ ...PR_412, statusCheckRollup })).cli.pullRequest('/w', 'fix/cache-eviction')).checks
}

test('check runs and commit statuses are counted together, skipped and neutral ones as passed', async () => {
  const passed = [run('build', 'SUCCESS'), run('docs', 'SKIPPED'), run('lint', 'NEUTRAL'), context('deploy/preview', 'SUCCESS')]
  const failed = [...['FAILURE', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].map((conclusion) => run(conclusion, conclusion)), context('coverage', 'FAILURE'), context('scan', 'ERROR')]
  const running = [run('test', null), run('e2e', null, { status: 'QUEUED' }), run('old', 'STALE'), context('review', 'PENDING'), context('required', 'EXPECTED')]
  assert.deepEqual(await checksOf([...passed, ...failed, ...running]), { passed: 4, failed: 7, running: 5 })
})

test('of the runs of one check only the latest counts, in whatever order they are listed', async () => {
  const later = { startedAt: '2026-12-30T09:30:00Z' }
  const runs = [run('test', 'FAILURE'), run('test', 'SUCCESS', later)]
  for (const rollup of [runs, [...runs].reverse()]) assert.deepEqual(await checksOf(rollup), { passed: 1, failed: 0, running: 0 })
  assert.deepEqual(await checksOf([run('test', 'FAILURE'), run('test', 'SUCCESS', { ...later, workflowName: 'nightly' })]), { passed: 1, failed: 1, running: 0 })
})

test('a run that is still to start is later than any that did', async () => {
  for (const startedAt of [null, '0001-01-01T00:00:00Z']) {
    assert.deepEqual(await checksOf([run('test', null, { status: 'QUEUED', startedAt }), run('test', 'FAILURE')]), { passed: 0, failed: 0, running: 1 })
  }
})

test('facts gh leaves out, or gives in a way that is not understood, are unknown', async () => {
  for (const facts of [{ title: undefined, updatedAt: undefined, statusCheckRollup: undefined }, { title: undefined, updatedAt: 'soon', statusCheckRollup: null }, { title: undefined, updatedAt: undefined, statusCheckRollup: [{ odd: true }] }]) {
    const found = foundValue(await cli(() => answered({ ...PR_412, ...facts })).cli.pullRequest('/w', 'fix/cache-eviction'))
    assert.deepEqual([found.number, found.title, found.updatedAt, found.checks], [412, '', null, null])
  }
})

test('a token that may not read checks still finds the pull request, and checks are not asked for again until forget', async () => {
  const x = cli((_file, args) => (args[3].includes('statusCheckRollup') ? failed(1, 'GraphQL: Resource not accessible by personal access token (node.statusCheckRollup.nodes.0)') : answered({ ...PR_412, headRefName: args.at(-1), statusCheckRollup: undefined })))
  const found = foundValue(await x.cli.pullRequest('/w', 'a'))
  assert.deepEqual([found.number, found.checks], [412, null])
  await x.cli.pullRequest('/w', 'b')
  const asked = () => x.exec.calls.map(({ args }) => args[3] === FIELDS)
  assert.deepEqual(asked(), [false, true, true])
  x.cli.forget()
  await x.cli.pullRequest('/w', 'a')
  assert.deepEqual(asked().slice(3), [false, true])
})

const LIST_FIELDS = `${FIELDS},statusCheckRollup`

const API_REPO = { owner: 'acme', name: 'api' }

test('the open pull requests of a repository are listed in one gh call, by the name the repository has now', async () => {
  const x = cli(() => answered([PR_412, { ...PR_412, number: 418, headRefName: 'chore/bump-deps', isDraft: true }]))
  const found = foundValue(await x.cli.openPullRequests(API_REPO, { from: 'me' }))
  assert.deepEqual(found.map(({ number, state, headBranch, checks }) => [number, state, headBranch, checks?.passed]), [[412, 'open', 'fix/cache-eviction', 0], [418, 'draft', 'chore/bump-deps', 0]])
  await x.cli.openPullRequests(API_REPO, { from: 'others' })
  const list = (limit: string) => ['pr', 'list', '-R', 'acme/api', '--state', 'open', '--limit', limit, '--json', LIST_FIELDS]
  assert.deepEqual(x.exec.calls.map(({ args }) => args), [
    [...list('100'), '--search=author:@me sort:created-desc'],
    // Mergify opens a pull request of its own for each batch it tests.
    [...list('50'), '--search=-author:@me -author:app/mergify sort:created-desc']
  ])
})

test('a pull request is found by its number, whatever its branch, and is null when there is none', async () => {
  const x = cli(() => answered(PR_412))
  assert.equal(foundValue(await x.cli.pullRequestByNumber({ repository: API_REPO, number: 412 })).headBranch, 'fix/cache-eviction')
  assert.deepEqual(x.exec.calls[0].args, ['pr', 'view', '-R', 'acme/api', '--json', LIST_FIELDS, '--', '412'])
  const none = cli(() => failed(1, 'GraphQL: Could not resolve to a PullRequest with the number of 9. (repository.pullRequest)'))
  assert.deepEqual(await none.cli.pullRequestByNumber({ repository: API_REPO, number: 9 }), ok(null))
})

test('with none open the list is empty; one that is not understood, or a failure, is refused', async () => {
  const listed = (script: ExecScript) => cli(script).cli.openPullRequests(API_REPO, { from: 'me' })
  assert.deepEqual(await listed(() => answered([])), ok([]))
  assert.deepEqual(await listed(() => answered([PR_412, { number: '418' }])), refusedBy('gh', 'unexpected-response'))
  assert.deepEqual(await listed(() => failed(1, 'HTTP 502')), refusedBy('gh', 'unknown'))
})

test('a token that may not read checks still lists the pull requests', async () => {
  const x = cli((_file, args) => (args.includes(LIST_FIELDS) ? failed(1, 'GraphQL: Resource not accessible by personal access token') : answered([{ ...PR_412, statusCheckRollup: undefined }])))
  assert.deepEqual(foundValue(await x.cli.openPullRequests(API_REPO, { from: 'me' })).map(({ number, checks }) => [number, checks]), [[412, null]])
})

test('a list is kept until it is as old as asked for, each on its own', async () => {
  const x = cli(() => answered([PR_412]))
  await x.cli.openPullRequests(API_REPO, { from: 'me' })
  await x.cli.openPullRequests(API_REPO, { from: 'others' })
  x.clock.advance(60_000)
  await x.cli.openPullRequests(API_REPO, { from: 'me' })
  assert.equal(x.exec.calls.length, 2)
  await x.cli.openPullRequests(API_REPO, { from: 'me', maxAgeMs: 60_000 })
  assert.equal(x.exec.calls.length, 3)
})

test('no pull request for the branch is null', async () => {
  const x = cli(() => failed(1, 'no pull requests found for branch "fix/cache-eviction"'))
  assert.deepEqual(await x.cli.pullRequest('/work/api-cache', 'fix/cache-eviction'), ok(null))
})

test('a pull request gh found by number, not by branch, is not the branch’s', async () => {
  for (const branch of ['412', '#412'])
    assert.deepEqual(await cli(() => answered(PR_412)).cli.pullRequest('/w', branch), ok(null))
})

const FIX_BRANCH = 'fix/flaky-test-login-timeout'
const FIX_431 = { number: 431, state: 'MERGED', isDraft: false, headRefName: FIX_BRANCH, createdAt: '2026-12-29T09:00:00Z', mergedAt: '2026-12-30T09:00:00Z' }
const OPENED_AT = Date.parse(FIX_431.createdAt)

test('what became of a branch is asked by the name of the repository, as its checkout may be gone, and tells when it was opened and merged', async () => {
  const x = cli(() => answered(FIX_431))
  assert.deepEqual(await x.cli.branchPullRequest(API_REPO, FIX_BRANCH), ok({ number: 431, state: 'merged', openedAt: OPENED_AT, mergedAt: Date.parse('2026-12-30T09:00:00Z') }))
  assert.deepEqual(x.exec.calls, [{ file: 'gh', args: ['pr', 'view', '-R', 'acme/api', '--json', 'number,state,isDraft,headRefName,createdAt,mergedAt', '--', FIX_BRANCH], options: { cwd: undefined, timeoutMs: 15_000 } }])
})

test('a branch whose pull request has not merged has no time of merging', async () => {
  const asked = (wire: object) => cli(() => answered({ ...FIX_431, ...wire })).cli.branchPullRequest(API_REPO, FIX_BRANCH)
  assert.deepEqual(await asked({ state: 'OPEN', mergedAt: null }), ok({ number: 431, state: 'open', openedAt: OPENED_AT, mergedAt: null }))
  assert.deepEqual(await asked({ state: 'OPEN', isDraft: true, mergedAt: null }), ok({ number: 431, state: 'draft', openedAt: OPENED_AT, mergedAt: null }))
  assert.deepEqual(await asked({ state: 'CLOSED', mergedAt: null }), ok({ number: 431, state: 'closed', openedAt: OPENED_AT, mergedAt: null }))
})

test('a branch without a pull request, or one gh took for a number, has none; a failure says nothing either way', async () => {
  const asked = (script: ExecScript, branch = FIX_BRANCH) => cli(script).cli.branchPullRequest(API_REPO, branch)
  assert.deepEqual(await asked(() => failed(1, `no pull requests found for branch "${FIX_BRANCH}"`)), ok(null))
  assert.deepEqual(await asked(() => answered(FIX_431), '431'), ok(null))
  assert.deepEqual(await asked(() => failed(1, 'HTTP 502')), refusedBy('gh', 'unknown'))
  assert.deepEqual(await asked(() => answered({ number: '431' })), refusedBy('gh', 'unexpected-response'))
})

test('what became of a branch is kept until it is as old as asked for', async () => {
  const x = cli(() => answered(FIX_431))
  await x.cli.branchPullRequest(API_REPO, FIX_BRANCH, { maxAgeMs: 60_000 })
  x.clock.advance(59_999)
  await x.cli.branchPullRequest(API_REPO, FIX_BRANCH, { maxAgeMs: 60_000 })
  assert.equal(x.exec.calls.length, 1)
  x.clock.advance(1)
  await x.cli.branchPullRequest(API_REPO, FIX_BRANCH, { maxAgeMs: 60_000 })
  assert.equal(x.exec.calls.length, 2)
})

test('exit 4 is gh not logged in; a missing gh is cli-missing; a timeout is unavailable; other failures are unknown', async () => {
  assert.deepEqual(await cli(() => failed(4, 'gh auth login')).cli.pullRequest('/w', 'b'), refusedBy('gh', 'cli-not-logged-in'))
  assert.deepEqual(await cli(throwing(new ProgramMissingError())).cli.pullRequest('/w', 'b'), refusedBy('gh', 'cli-missing'))
  assert.deepEqual(await cli(throwing(new ExecTimeoutError())).cli.pullRequest('/w', 'b'), refusedBy('gh', 'unavailable'))
  assert.deepEqual(await cli(throwing(new Error('the program could not be run'))).cli.pullRequest('/w', 'b'), refusedBy('gh', 'unknown'))
  assert.deepEqual(await cli(() => failed(1, 'HTTP 502')).cli.pullRequest('/w', 'b'), refusedBy('gh', 'unknown'))
})

test('output that is not the expected JSON is unexpected-response', async () => {
  const outputs = ['', 'not json', '{"number":"412"}', JSON.stringify({ ...PR_412, state: 'LOCKED' })]
  for (const stdout of outputs)
    assert.deepEqual(await cli(() => answered(stdout)).cli.pullRequest('/w', 'b'), refusedBy('gh', 'unexpected-response'))
})

test('the branch always follows --, so one that looks like a flag cannot be read as an option', async () => {
  const x = cli(() => failed(1, 'no pull requests found'))
  await x.cli.pullRequest('/w', '--web')
  assert.deepEqual(x.exec.calls[0].args, [...VIEW_412, '--web'])
})

test('answers are cached per path and branch', async () => {
  const x = cli(prOk)
  await x.cli.pullRequest('/w', 'b')
  await x.cli.pullRequest('/w', 'b')
  assert.equal(x.exec.calls.length, 1)
  await x.cli.pullRequest('/w', 'c')
  await x.cli.pullRequest('/x', 'b')
  assert.equal(x.exec.calls.length, 3)
})

test('a null answer is cached too', async () => {
  const x = cli((_file, args) => failed(1, args[0] === 'pr' ? 'no pull requests found' : 'no git remotes found'))
  await x.cli.pullRequest('/w', 'b')
  await x.cli.pullRequest('/w', 'b')
  await x.cli.repository('/w')
  await x.cli.repository('/w')
  assert.equal(x.exec.calls.length, 2)
})

test('an answer is asked for again once it is as old as the caller allows, and serves every caller from then on', async () => {
  const x = cli(prOk)
  await x.cli.pullRequest('/w', 'b')
  x.clock.advance(59_999)
  await x.cli.pullRequest('/w', 'b', { maxAgeMs: 60_000 })
  assert.equal(x.exec.calls.length, 1)
  x.clock.advance(1)
  await x.cli.pullRequest('/w', 'b')
  assert.equal(x.exec.calls.length, 1)
  await x.cli.pullRequest('/w', 'b', { maxAgeMs: 60_000 })
  await x.cli.pullRequest('/w', 'b', { maxAgeMs: 60_000 })
  assert.equal(x.exec.calls.length, 2)
})

test('the age of an answer counts from when it was asked for', async () => {
  const x = cli((file, args, options) => {
    x.clock.advance(10_000)
    return prOk(file, args, options)
  })
  await x.cli.pullRequest('/w', 'b')
  x.clock.advance(50_000)
  await x.cli.pullRequest('/w', 'b', { maxAgeMs: 60_000 })
  assert.equal(x.exec.calls.length, 2)
})

test('an answer from a clock that has since been set back is not taken for a fresh one', async () => {
  const x = cli(prOk)
  await x.cli.pullRequest('/w', 'b')
  x.clock.advance(-3_600_000)
  await x.cli.pullRequest('/w', 'b', { maxAgeMs: 0 })
  await x.cli.pullRequest('/w', 'b', { maxAgeMs: 60_000 })
  assert.equal(x.exec.calls.length, 2)
})

test('a maximum age of nothing and forget bypass the cache', async () => {
  const x = cli(prOk)
  await x.cli.pullRequest('/w', 'b')
  await x.cli.pullRequest('/w', 'b', { maxAgeMs: 0 })
  assert.equal(x.exec.calls.length, 2)
  x.cli.forget()
  await x.cli.pullRequest('/w', 'b')
  await x.cli.repository('/w')
  await x.cli.repository('/w')
  assert.equal(x.exec.calls.length, 4)
})

test('a fresh answer replaces the cached one', async () => {
  let state = 'OPEN'
  const x = cli(() => answered({ ...PR_412, headRefName: 'b', state }))
  await x.cli.pullRequest('/w', 'b')
  state = 'MERGED'
  await x.cli.pullRequest('/w', 'b', { maxAgeMs: 0 })
  assert.equal(foundValue(await x.cli.pullRequest('/w', 'b')).state, 'merged')
})

test('refusals are not cached', async () => {
  const x = cli(() => failed(4))
  await x.cli.pullRequest('/w', 'b')
  await x.cli.pullRequest('/w', 'b')
  await x.cli.repository('/w')
  await x.cli.repository('/w')
  assert.equal(x.exec.calls.length, 4)
})

test('an answer that arrives after forget is not cached', async () => {
  const x = cli(prOk)
  const underWay = x.cli.pullRequest('/w', 'b')
  x.cli.forget()
  await underWay
  await x.cli.pullRequest('/w', 'b')
  assert.equal(x.exec.calls.length, 2)
})

/** Runs that end only when the test says how, in the order they began. */
function heldRuns() {
  const runs: PromiseWithResolvers<ExecResult>[] = []
  const script: ExecScript = () => {
    const run = Promise.withResolvers<ExecResult>()
    runs.push(run)
    return run.promise
  }
  return { runs, script }
}

test('at most six gh calls run at once, and one that fails or is refused makes way for the next as well', async () => {
  const { runs, script } = heldRuns()
  const x = cli(script)
  const paths = Array.from({ length: 9 }, (_, index) => `/work/api-${index}`)
  const lookups = paths.map((path) => x.cli.repository(path))
  const started = async () => {
    await new Promise((resolve) => setImmediate(resolve))
    return x.exec.calls.map(({ options }) => options.cwd)
  }
  assert.deepEqual(await started(), paths.slice(0, 6))
  runs[0].reject(new ProgramMissingError())
  assert.deepEqual(await started(), paths.slice(0, 7))
  runs[1].resolve(failed(4))
  assert.deepEqual(await started(), paths.slice(0, 8))
  runs[2].resolve(answered(REPO))
  assert.deepEqual(await started(), paths)
  for (const run of runs) run.resolve(answered(REPO))
  const answers = await Promise.all(lookups)
  assert.deepEqual(answers.slice(0, 2), [refusedBy('gh', 'cli-missing'), refusedBy('gh', 'cli-not-logged-in')])
  assert.equal(answers.slice(2).every(({ ok }) => ok), true)
})

test('the token is read once from the mergify CLI, pinned to the Mergify API URL', async () => {
  const x = cli(() => answered('mut_test_0000\n'))
  assert.deepEqual(await x.cli.importToken(), ok('mut_test_0000'))
  assert.deepEqual(x.exec.calls, [
    { file: 'mergify', args: ['auth', 'token', '--api-url', 'https://api.mergify.com'], options: { timeoutMs: 15_000 } }
  ])
})

test('the import is never cached', async () => {
  const x = cli(() => answered('mut_test_0000'))
  await x.cli.importToken()
  await x.cli.importToken()
  assert.equal(x.exec.calls.length, 2)
})

for (const stdout of ['', 'Not logged in', 'mut_test_0000 extra', 'mut_a\nmut_b', 'token: mut_test_0000', 'ghp_other'])
  test(`output ${JSON.stringify(stdout)} is not taken for a token`, async () => {
    assert.deepEqual(await cli(() => answered(stdout)).cli.importToken(), refusedBy('mergify', 'cli-not-logged-in'))
  })

test('a failing, missing or too slow mergify CLI is told apart', async () => {
  assert.deepEqual(await cli(() => failed(1, 'run mergify auth login')).cli.importToken(), refusedBy('mergify', 'cli-not-logged-in'))
  assert.deepEqual(await cli(throwing(new ProgramMissingError())).cli.importToken(), refusedBy('mergify', 'cli-missing'))
  assert.deepEqual(await cli(throwing(new ExecTimeoutError())).cli.importToken(), refusedBy('mergify', 'unavailable'))
})

test('nothing the mergify CLI printed appears in a refusal', async () => {
  const result = await cli(() => ({ exitCode: 1, stdout: 'mut_test_0000', stderr: 'mut_test_0000' })).cli.importToken()
  assert.equal(result.ok, false)
  assert.ok(!JSON.stringify(result).includes('mut_test_0000'))
})

test('an exec failure of any kind yields a refusal without the error object', async () => {
  const error = Object.assign(new Error('boom mut_test_0000'), { stdout: 'mut_test_0000' })
  assert.deepEqual(await cli(throwing(error)).cli.importToken(), refusedBy('mergify', 'unknown'))
})
