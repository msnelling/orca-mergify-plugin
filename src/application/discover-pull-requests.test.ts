import { assert, test } from 'orca/testing'
import type { RepositoryRef } from '../domain/queue.ts'
import { createPullRequestDiscovery, type Discovery, type Rows } from './discover-pull-requests.ts'
import { fakeLocator, fakeWorkspaces } from './fakes.ts'
import { type LocalWorkspace, type LocatedPullRequest, ok, type Refusal, type Result, refuse } from './ports.ts'
import { entry412, focusOn, openPullRequest, project, repo, stored412, stored412Left, webProject, webRepo, ws412 } from './watch-harness.ts'

const patch423 = openPullRequest(423, 'octo-dev-patch-1')

type Lists = Result<LocatedPullRequest[]>
/** `theirs` are listed only when they are given. */
type Setup = { workspaces?: LocalWorkspace[]; mine?: Lists; theirs?: Lists; focused?: RepositoryRef }

/** Two repositories are checked out: `repo`, where the user has opened `mine`, and `webRepo`, where nothing is open. */
function make({ workspaces: local = [], mine = ok([patch423]), theirs, focused }: Setup = {}) {
  const locator = fakeLocator()
  const workspaces = fakeWorkspaces()
  workspaces.projects = async () => ok([project, webProject])
  workspaces.local = async () => ok(local)
  workspaces.focused = async () => ok(focused ? focusOn(focused) : null)
  locator.repository = async (path) => ok({ repository: path === webProject.path ? webRepo : repo, defaultBranch: 'main' })
  locator.pullRequest = async (_, branch) => ok(branch === ws412.branch ? openPullRequest(412, branch) : null)
  locator.openPullRequests = async ({ name }, { from }) => (name === webRepo.name ? ok([]) : from === 'me' ? mine : (theirs ?? ok([])))
  const discovery = createPullRequestDiscovery({ locator, workspaces, includesOthers: async () => theirs !== undefined })
  const refusals: Refusal[] = []
  async function discover(tracked: Rows = {}, others: Rows = {}): Promise<Discovery> {
    const found = await discovery.discover({ tracked, others }, { full: false, report: (refusal) => refusals.push(refusal) })
    assert.ok(found.ok)
    return found.value
  }
  return { discover, locator, refusals }
}

const linksOf = ({ rows }: Discovery) => Object.entries(rows).map(([key, { workspaceId, branch }]) => [key, workspaceId, branch])

test('a pull request the user opened is followed though no workspace has its branch', async () => {
  const { rows } = await make().discover()
  const { headBranch, number, ...told } = patch423
  assert.deepEqual(rows, {
    'acme/api#423': { ref: { repository: repo, number }, workspaceId: null, projectId: null, branch: headBranch, ...told, standing: { kind: 'not-queued' }, readiness: null, failedTests: [] }
  })
})

test('one that is also checked out belongs to its workspace', async () => {
  const m = make({ workspaces: [ws412], mine: ok([patch423, openPullRequest(412, 'fix/cache-eviction')]) })
  assert.deepEqual(linksOf(await m.discover()).sort(), [['acme/api#412', ws412.id, ws412.branch], ['acme/api#423', null, 'octo-dev-patch-1']])
})

test('one that is tracked keeps its standing and, while that lasts, its workspace, with the facts of the list', async () => {
  const m = make({ mine: ok([{ ...openPullRequest(412, 'fix/cache-eviction'), title: 'Evict entries' }]) })
  const { standing, workspaceId } = stored412Left.pullRequests['acme/api#412']
  const row = (await m.discover(stored412Left.pullRequests)).rows['acme/api#412']
  assert.deepEqual([row.standing, row.workspaceId, row.title], [standing, workspaceId, 'Evict entries'])
})

test('one without a workspace is dropped once it is no longer open, but not while the list cannot be read', async () => {
  const { rows } = await make().discover()
  const refused = make({ mine: refuse('unavailable') })
  assert.deepEqual([(await refused.discover(rows)).rows, refused.refusals.map(({ code }) => code)], [rows, ['unavailable']])
  assert.deepEqual((await make({ mine: ok([]) }).discover(rows)).rows, {})
})

test('one without a workspace also outlasts a refresh that cannot tell which repository is checked out where', async () => {
  const { rows } = await make().discover()
  const unknown = make()
  unknown.locator.repository = async () => refuse('unavailable')
  assert.deepEqual((await unknown.discover(rows)).rows, rows)
  unknown.locator.repository = async () => ok(null)
  assert.deepEqual((await unknown.discover(rows)).rows, {})
})

test('a list that cannot be read keeps no pull request whose workspace has moved on', async () => {
  assert.deepEqual((await make({ mine: refuse('unavailable') }).discover(stored412.pullRequests)).rows, {})
})

test('a workspace is asked about again once its branch turns up among the open pull requests on show', async () => {
  const agesFor = async (setup: Setup) => {
    const m = make({ workspaces: [ws412], ...setup })
    await m.discover()
    return m.locator.calls.filter(({ method }) => method === 'pullRequest').map(({ args }) => args[2])
  }
  const mine = ok([openPullRequest(412, ws412.branch ?? '')])
  assert.deepEqual(await agesFor({ mine, focused: repo }), [{ maxAgeMs: 60_000 }])
  assert.deepEqual([await agesFor({ focused: repo }), await agesFor({ mine })], [[{ maxAgeMs: undefined }], [{ maxAgeMs: undefined }]])
})

test('each repository is listed once, however often it is checked out, and anew after a minute when it is on show', async () => {
  const m = make({ workspaces: [ws412], focused: repo })
  await m.discover()
  assert.deepEqual(m.locator.calls.filter(({ method }) => method === 'openPullRequests').map(({ args }) => args), [
    [repo, { from: 'me', maxAgeMs: 60_000 }],
    [webRepo, { from: 'me', maxAgeMs: undefined }]
  ])
})

const bump430 = openPullRequest(430, 'renovate/linter')

test('the pull requests of others are listed only when asked for, of the repository on show, and apart from those that are followed', async () => {
  const listed = async (setup: Setup) => {
    const m = make(setup)
    const { others } = await m.discover()
    return [others, m.locator.calls.filter(({ args }) => (args[1] as { from?: string } | undefined)?.from === 'others').map(({ args }) => args[0])]
  }
  assert.deepEqual([await listed({ focused: repo }), await listed({ theirs: ok([bump430]) })], [[null, []], [null, []]])
  const m = make({ workspaces: [ws412], theirs: ok([bump430, openPullRequest(412, 'fix/cache-eviction')]), focused: repo })
  const { rows, others } = await m.discover()
  assert.deepEqual([Object.keys(rows).sort(), others?.repository, Object.keys(others?.rows ?? {})], [['acme/api#412', 'acme/api#423'], 'acme/api', ['acme/api#430']])
  assert.equal(others?.rows['acme/api#430'].workspaceId, null)
})

test('one of others keeps what was known of it, also while the list cannot be read', async () => {
  const listed = (await make({ theirs: ok([bump430]), focused: repo }).discover()).others?.rows ?? {}
  const known: Rows = { 'acme/api#430': { ...listed['acme/api#430'], standing: { kind: 'queued', entry: { ...entry412, number: 430 } } } }
  const rowsKnown = async (m: ReturnType<typeof make>) => (await m.discover({}, known)).others?.rows
  assert.deepEqual(await rowsKnown(make({ theirs: ok([bump430]), focused: repo })), known)
  const refused = make({ theirs: refuse('unavailable'), focused: repo })
  assert.deepEqual([await rowsKnown(refused), refused.refusals.map(({ code }) => code)], [known, ['unavailable']])
  assert.deepEqual(await rowsKnown(make({ theirs: ok([]), focused: repo })), {})
  assert.deepEqual(await rowsKnown(make({ theirs: refuse('unavailable'), focused: webRepo })), {})
})

test('one that is followed though no lookup finds it is asked about by number, and stays as it was while that is refused', async () => {
  const row = { ...stored412Left.pullRequests['acme/api#412'], workspaceId: null }
  const m = make({ focused: repo })
  m.locator.pullRequestByNumber = async () => ok({ ...openPullRequest(412, 'fix/cache-eviction'), title: 'Evict entries', base: 'release' })
  const told = (await m.discover({ 'acme/api#412': row })).rows['acme/api#412']
  assert.deepEqual(told, { ...row, title: 'Evict entries', base: 'release' })
  assert.deepEqual(m.locator.calls.filter(({ method }) => method === 'pullRequestByNumber').map(({ args }) => args), [[row.ref, { maxAgeMs: 60_000 }]])
  m.locator.pullRequestByNumber = async () => refuse('unavailable')
  assert.deepEqual([(await m.discover({ 'acme/api#412': row })).rows['acme/api#412'], m.refusals.length], [row, 1])
})
