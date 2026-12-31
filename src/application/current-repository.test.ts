import { assert, test } from 'orca/testing'
import { createCurrentRepository } from './current-repository.ts'
import { fakeLocator, fakeWorkspaces } from './fakes.ts'
import { type LocalWorkspace, type LocatedRepository, ok, refuse } from './ports.ts'
import { project, repo, webProject, webRepo, ws412, ws418, wsNotGitHub } from './watch-harness.ts'

const wsWeb: LocalWorkspace = { id: 'identity:ws-web', projectId: webProject.id, path: '/work/web-cart', branch: 'feat/cart' }

const api: LocatedRepository = { repository: repo, defaultBranch: 'main' }
const web: LocatedRepository = { repository: webRepo, defaultBranch: 'trunk' }
const heldFor = (located: LocatedRepository, { id, branch }: LocalWorkspace) => ({ ...located, workspace: { id, branch } })
const api412 = heldFor(api, ws412)
const webCart = heldFor(web, wsWeb)

function make({ connected = true }: { connected?: boolean } = {}) {
  const workspaces = fakeWorkspaces()
  const locator = fakeLocator()
  const m = { connected, focused: ws412 as LocalWorkspace | null }
  workspaces.focused = async () => ok(m.focused)
  workspaces.projects = async () => ok([project, webProject])
  locator.repository = async (path) => {
    if (path === wsNotGitHub.path) return ok(null)
    return ok(path === webProject.path ? web : api)
  }
  const current = createCurrentRepository({ workspaces, locator, isConnected: () => m.connected })
  const told: unknown[] = []
  const stop = current.subscribe(() => told.push(current.held()))
  return Object.assign(m, { workspaces, locator, current, told, stop })
}

test('until it has been looked up, the repository is unknown', () => {
  assert.equal(make().current.held(), undefined)
})

test('it is the repository of the focused workspace with which one that is, told to subscribers only when either changes', async () => {
  const m = make()
  await m.current.follow()
  assert.deepEqual(m.current.held(), api412)
  await m.current.follow()
  m.focused = ws418
  await m.current.follow()
  m.focused = wsWeb
  await m.current.follow()
  assert.deepEqual(m.told, [api412, heldFor(api, ws418), webCart])
  m.stop()
  m.focused = ws412
  await m.current.follow()
  assert.equal(m.told.length, 3)
})

test('a workspace that is on another branch is told too', async () => {
  const m = make()
  await m.current.follow()
  m.focused = { ...ws412, branch: 'fix/other' }
  await m.current.follow()
  assert.deepEqual(m.told, [api412, heldFor(api, m.focused)])
})

test('it is asked for where the watch asks: at the project, or at the workspace when no listed project holds it', async () => {
  const m = make()
  await m.current.follow()
  m.focused = { ...ws412, projectId: 'p-remote' }
  await m.current.follow()
  assert.deepEqual(m.locator.calls.map(({ args }) => args), [[project.path], [ws412.path]])
})

test('no focused workspace, or one without a GitHub repository, is none', async () => {
  for (const focused of [null, wsNotGitHub]) {
    const m = make()
    await m.current.follow()
    m.focused = focused
    await m.current.follow()
    assert.deepEqual(m.told, [api412, null])
  }
})

test('a refused lookup keeps what was held, and the next one asks again', async () => {
  for (const method of ['focused', 'projects', 'repository'] as const) {
    const m = make()
    await m.current.follow()
    m.focused = wsWeb
    const port = method === 'repository' ? m.locator : m.workspaces
    const answer = Reflect.get(port, method)
    Reflect.set(port, method, async () => refuse('unavailable'))
    await m.current.follow()
    assert.deepEqual(m.current.held(), api412)
    Reflect.set(port, method, answer)
    await m.current.follow()
    assert.deepEqual(m.current.held(), webCart)
  }
})

test('a late answer for a workspace that is no longer focused is dropped', async () => {
  const m = make()
  const { repository } = m.locator
  let release = () => {}
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  m.locator.repository = async (path) => {
    if (path === project.path) await released
    return repository(path)
  }
  const late = m.current.follow()
  m.focused = wsWeb
  await m.current.follow()
  release()
  await late
  assert.deepEqual(m.told, [webCart])
})

test('while disconnected nothing is looked up or held', async () => {
  const m = make({ connected: false })
  await m.current.follow()
  assert.deepEqual([m.workspaces.calls, m.locator.calls, m.told], [[], [], []])
  m.connected = true
  await m.current.follow()
  m.connected = false
  await m.current.follow()
  assert.deepEqual(m.told, [api412, undefined])
})
