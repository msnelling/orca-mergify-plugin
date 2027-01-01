import { assert, test } from 'orca/testing'
import { attemptKey, type BranchPullRequest, type FixDispatch } from '../domain/fix-dispatch.ts'
import { fakeLocator } from './fakes.ts'
import { createFixLookout } from './follow-fixes.ts'
import { ok, type Refusal, refuse, type Result } from './ports.ts'
import { dispatchLogin, ref412, repo } from './watch-harness.ts'

const BRANCH = 'fix/flaky-test-login-timeout'
const open: BranchPullRequest = { number: 431, state: 'open', mergedAt: null, openedAt: dispatchLogin.at }
const merged: BranchPullRequest = { number: 431, state: 'merged', mergedAt: 1_699_995_000_000, openedAt: dispatchLogin.at }
const { openedAt: _, ...ownMerged } = merged
/** By id, the branch each listed workspace is on. */
const LISTED = new Map<string, string | null>([[dispatchLogin.workspaceId, BRANCH]])
const NONE = new Map<string, string | null>()
const LOGIN = attemptKey(dispatchLogin)

function make(answer: Result<BranchPullRequest | null> = ok(null)) {
  const locator = fakeLocator()
  locator.branchPullRequest = async () => answer
  const reported: Refusal[] = []
  const look = (dispatches: FixDispatch[], listed: ReadonlyMap<string, string | null> = LISTED) => createFixLookout({ locator }).look(dispatches, listed, (refusal) => reported.push(refusal))
  const asked = () => locator.calls.filter(({ method }) => method === 'branchPullRequest').map(({ args }) => args)
  return { look, asked, reported }
}

test('each attempt is sighted under its own key: whether its workspace is listed, and what became of its branch in the repository of its target', async () => {
  const m = make(ok(open))
  const check: FixDispatch = { ...dispatchLogin, key: 'check', workspaceId: 'identity:ws-check', branch: 'fix/ci', target: { kind: 'check', pullRequest: ref412, checkName: 'ci' } }
  const sightings = await m.look([dispatchLogin, check])
  assert.deepEqual([...sightings], [
    [LOGIN, { workspaceListed: true, branch: BRANCH, pullRequest: { number: 431, state: 'open', mergedAt: null } }],
    [attemptKey(check), { workspaceListed: false, branch: 'fix/ci', pullRequest: { number: 431, state: 'open', mergedAt: null } }]
  ])
  assert.deepEqual(m.asked(), [[repo, BRANCH, { maxAgeMs: 60_000 }], [repo, 'fix/ci', { maxAgeMs: 60_000 }]])
})

test('a branch without a pull request is sighted without one', async () => {
  assert.deepEqual([...(await make().look([dispatchLogin], NONE))], [[LOGIN, { workspaceListed: false, branch: BRANCH, pullRequest: null }]])
})

test('a pull request opened before the agent was sent is not its own', async () => {
  const sightings = await make(ok({ ...merged, openedAt: dispatchLogin.at === null ? 0 : dispatchLogin.at - 1 })).look([dispatchLogin])
  assert.equal(sightings.get(LOGIN)?.pullRequest, null)
})

test('a fix that merged is not asked about again', async () => {
  const m = make(ok(open))
  const sightings = await m.look([{ ...dispatchLogin, pullRequest: ownMerged }])
  assert.deepEqual(sightings.get(LOGIN), { workspaceListed: true, branch: BRANCH, pullRequest: ownMerged })
  assert.deepEqual(m.asked(), [])
})

test('a branch that Orca did not tell when the agent was sent is that of its workspace in the list', async () => {
  const m = make(ok(open))
  const sightings = await m.look([{ ...dispatchLogin, branch: null }], new Map([[dispatchLogin.workspaceId, 'fix/learnt']]))
  assert.deepEqual(sightings.get(LOGIN), { workspaceListed: true, branch: 'fix/learnt', pullRequest: { number: 431, state: 'open', mergedAt: null } })
  assert.deepEqual(m.asked(), [[repo, 'fix/learnt', { maxAgeMs: 60_000 }]])
})

test('an attempt whose branch is not known is not sighted: its workspace going would say nothing of a pull request', async () => {
  const m = make(ok(open))
  const unknown = { ...dispatchLogin, branch: null }
  assert.equal((await m.look([unknown], NONE)).size, 0)
  assert.equal((await m.look([unknown], new Map([[dispatchLogin.workspaceId, null]]))).size, 0)
  assert.deepEqual(m.asked(), [])
})

test('an attempt whose branch cannot be asked about is not sighted, so that a workspace that went is not taken for a fix given up; the refusal is reported', async () => {
  const m = make(refuse('cli-not-logged-in'))
  assert.equal((await m.look([dispatchLogin], NONE)).size, 0)
  assert.deepEqual(m.reported, [{ code: 'cli-not-logged-in', detail: null }])
})
