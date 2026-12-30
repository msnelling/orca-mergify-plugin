/// <reference lib="es2024.promise" />
import { assert, test } from 'orca/testing'
import { ok, type Refusal, type RefusalCode, type Result } from '../application/ports.ts'
import { answered, type ExecScript, fakeExec } from './fake-exec.ts'
import { createLocalCli } from './local-cli.ts'
import { type ExecResult, ExecTimeoutError, ProgramMissingError } from './node-exec.ts'

const VIEW_412 = ['pr', 'view', '--json', 'number,state,isDraft,headRefName,url', '--']
const PR_412 = {
  number: 412,
  state: 'OPEN',
  isDraft: false,
  headRefName: 'fix/cache-eviction',
  url: 'https://github.com/acme/api/pull/412'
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
  return { cli: createLocalCli({ execFile: exec }), exec }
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
      url: 'https://github.com/acme/api/pull/412'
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

test('no pull request for the branch is null', async () => {
  const x = cli(() => failed(1, 'no pull requests found for branch "fix/cache-eviction"'))
  assert.deepEqual(await x.cli.pullRequest('/work/api-cache', 'fix/cache-eviction'), ok(null))
})

test('a pull request gh found by number, not by branch, is not the branch’s', async () => {
  for (const branch of ['412', '#412'])
    assert.deepEqual(await cli(() => answered(PR_412)).cli.pullRequest('/w', branch), ok(null))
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

test('fresh and forget bypass the cache', async () => {
  const x = cli(prOk)
  await x.cli.pullRequest('/w', 'b')
  await x.cli.pullRequest('/w', 'b', { fresh: true })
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
  await x.cli.pullRequest('/w', 'b', { fresh: true })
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

test("a page opens in a tab of Orca's browser, in the workspace named", async () => {
  const exec = fakeExec(() => answered({ ok: true }))
  assert.deepEqual(await createLocalCli({ execFile: exec }).openTab('https://github.com/acme/api/pull/412', 'identity:ws-412'), ok(undefined))
  assert.deepEqual(exec.calls.map(({ file, args }) => [file, ...args]), [
    ['orca', 'browser', 'tab', 'create', '--url', 'https://github.com/acme/api/pull/412', '--worktree', 'identity:ws-412', '--focus', '--json']
  ])
})

test('a tab that cannot be opened names the orca CLI, missing or not', async () => {
  const openWith = (script: ExecScript) => createLocalCli({ execFile: fakeExec(script) }).openTab('https://github.com/acme/api/pull/412', 'identity:ws-412')
  assert.deepEqual(await openWith(() => ({ exitCode: 1, stdout: '', stderr: 'selector_not_found' })), { ok: false, refusal: { code: 'unknown', detail: null, program: 'orca' } })
  const missing = await openWith(() => {
    throw new ProgramMissingError()
  })
  assert.deepEqual(missing, { ok: false, refusal: { code: 'cli-missing', detail: null, program: 'orca' } })
})
