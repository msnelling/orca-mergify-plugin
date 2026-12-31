import { assert, test } from 'orca/testing'
import type { RepositoryRef } from '../domain/queue.ts'
import { createPullRequestDiscovery, type Discovery, type Rows } from './discover-pull-requests.ts'
import { fakeLocator, fakeWorkspaces } from './fakes.ts'
import { type LocalWorkspace, type LocatedPullRequest, ok, type Refusal, type Result, refuse } from './ports.ts'
import { entry412, openPullRequest, project, repo, stored412, stored412Left, webProject, webRepo, ws412 } from './watch-harness.ts'

const patch423 = openPullRequest(423, 'octo-dev-patch-1')

type Lists = Result<LocatedPullRequest[]>
/** `everyones` are listed only when they are given. */
type Setup = { workspaces?: LocalWorkspace[]; mine?: Lists; everyones?: Lists; focused?: RepositoryRef }

/** Two repositories are checked out: `repo`, where the user has opened `mine`, and `webRepo`, where nothing is open. */
function make({ workspaces: local = [], mine = ok([patch423]), everyones, focused }: Setup = {}) {
  const locator = fakeLocator()
  const workspaces = fakeWorkspaces()
  workspaces.projects = async () => ok([project, webProject])
  workspaces.local = async () => ok(local)
  locator.repository = async (path) => ok({ repository: path === webProject.path ? webRepo : repo, defaultBranch: 'main' })
  locator.pullRequest = async (_, branch) => ok(branch === ws412.branch ? openPullRequest(412, branch) : null)
  locator.openPullRequests = async (path, { from }) => (path === webProject.path ? ok([]) : from === 'me' ? mine : (everyones ?? ok([])))
  const discovery = createPullRequestDiscovery({ locator, workspaces, focused: () => focused ?? null, includesOthers: async () => everyones !== undefined })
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
    [project.path, { from: 'me', maxAgeMs: 60_000 }],
    [webProject.path, { from: 'me', maxAgeMs: undefined }]
  ])
})

const bump430 = openPullRequest(430, 'renovate/linter')

test('the pull requests of others are listed only when asked for, and apart from those that are followed', async () => {
  const quiet = make()
  assert.equal((await quiet.discover()).others, null)
  assert.ok(!quiet.locator.calls.some(({ args }) => (args[1] as { from?: string } | undefined)?.from === 'everyone'))
  const { rows, others } = await make({ workspaces: [ws412], everyones: ok([patch423, bump430, openPullRequest(412, 'fix/cache-eviction')]) }).discover()
  assert.deepEqual([Object.keys(rows).sort(), Object.keys(others ?? {})], [['acme/api#412', 'acme/api#423'], ['acme/api#430']])
  assert.deepEqual([others?.['acme/api#430'].title, others?.['acme/api#430'].workspaceId], ['Change 430', null])
})

test('one of others keeps what was known of it, also while the list cannot be read', async () => {
  const listed = (await make({ everyones: ok([bump430]) }).discover()).others ?? {}
  const known: Rows = { 'acme/api#430': { ...listed['acme/api#430'], standing: { kind: 'queued', entry: { ...entry412, number: 430 } } } }
  assert.deepEqual((await make({ everyones: ok([bump430]) }).discover({}, known)).others, known)
  const refused = make({ everyones: refuse('unavailable') })
  assert.deepEqual([(await refused.discover({}, known)).others, refused.refusals.map(({ code }) => code)], [known, ['unavailable']])
  assert.deepEqual((await make({ everyones: ok([]) }).discover({}, known)).others, {})
})
