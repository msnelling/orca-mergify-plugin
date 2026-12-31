import { assert, test } from 'orca/testing'
import type { RepositoryRef } from '../domain/queue.ts'
import { createPullRequestDiscovery, type Discovery, type Rows } from './discover-pull-requests.ts'
import { fakeLocator, fakeWorkspaces } from './fakes.ts'
import { type LocalWorkspace, type LocatedPullRequest, ok, type Refusal, type Result, refuse } from './ports.ts'
import { openPullRequest, project, repo, stored412, stored412Left, webProject, webRepo, ws412 } from './watch-harness.ts'

const patch423 = openPullRequest(423, 'octo-dev-patch-1')

type Setup = { workspaces?: LocalWorkspace[]; mine?: Result<LocatedPullRequest[]>; focused?: RepositoryRef }

/** Two repositories are checked out: `repo`, where the user has opened `mine`, and `webRepo`, where nothing is open. */
function make({ workspaces: local = [], mine = ok([patch423]), focused }: Setup = {}) {
  const locator = fakeLocator()
  const workspaces = fakeWorkspaces()
  workspaces.projects = async () => ok([project, webProject])
  workspaces.local = async () => ok(local)
  locator.repository = async (path) => ok({ repository: path === webProject.path ? webRepo : repo, defaultBranch: 'main' })
  locator.pullRequest = async (_, branch) => ok(branch === ws412.branch ? openPullRequest(412, branch) : null)
  locator.openPullRequests = async (path) => (path === webProject.path ? ok([]) : mine)
  const discovery = createPullRequestDiscovery({ locator, workspaces, focused: () => focused ?? null })
  const refusals: Refusal[] = []
  async function discover(tracked: Rows = {}): Promise<Discovery> {
    const found = await discovery.discover(tracked, { full: false, report: (refusal) => refusals.push(refusal) })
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
