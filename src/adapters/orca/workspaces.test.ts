import { assert, hostError, test } from 'orca/testing'
import { ok, type Result, refuse } from '../../application/ports.ts'
import { mountOrca } from './mount.ts'
import { createWorkspaces } from './workspaces.ts'

const row = (id: string, hostId: string | null, branch: string | null, name = 'api-other') => ({
  id,
  kind: 'worktree' as const,
  name,
  projectId: 'p-api',
  path: `/work/${name}`,
  branch,
  hostId
})

const list = {
  workspaces: [
    row('identity:ws-412', 'local', 'fix/cache-eviction', 'api-cache'),
    row('identity:ws-418', null, 'chore/bump-deps', 'api-deps'),
    row('identity:ws-ssh', 'ssh:build-box', 'feat/x'),
    row('identity:ws-rt', 'runtime:pair', 'feat/y')
  ],
  truncated: false
}

const removed412 = { workspaceId: 'raw-ws-412', workspaceListId: 'identity:ws-412', kind: 'worktree' as const, path: '/work/api-cache' }

const changedTo = (workspaceId: string, branch: string) => ({ context: { workspaceId, branch, displayName: 'api', terminals: [] } })

/** The ids a listing answered; fails the test when it was refused. */
function idsOf(listing: Result<{ id: string }[]>): string[] {
  assert.ok(listing.ok)
  return listing.value.map(({ id }) => id)
}

test('only workspaces on this machine are listed, mapped field by field', async () => {
  const m = await mountOrca({ results: { 'workspace.list': list } })
  assert.deepEqual(await createWorkspaces(m.orca).local(), ok([
    { id: 'identity:ws-412', projectId: 'p-api', name: 'api-cache', path: '/work/api-cache', branch: 'fix/cache-eviction' },
    { id: 'identity:ws-418', projectId: 'p-api', name: 'api-deps', path: '/work/api-deps', branch: 'chore/bump-deps' }
  ]))
})

test('only local git projects are listed', async () => {
  const projects = [
    { id: 'p-api', name: 'api', kind: 'git' as const, hostId: 'local', path: '/work/api' },
    { id: 'p-notes', name: 'notes', kind: 'folder' as const, hostId: 'local', path: '/work/notes' },
    { id: 'p-far', name: 'far', kind: 'git' as const, hostId: 'ssh:build-box', path: '/srv/far' }
  ]
  const m = await mountOrca({ results: { 'project.list': { projects, truncated: false } } })
  assert.deepEqual(await createWorkspaces(m.orca).projects(), ok([{ id: 'p-api', name: 'api', path: '/work/api' }]))
})

test('the focused workspace is joined to its list row; a remote or unknown one is null', async () => {
  const at = async (context: unknown) => {
    const m = await mountOrca({ results: { 'workspace.list': list, 'workspace.readContext': context } })
    return createWorkspaces(m.orca).focused()
  }
  const listed = { id: 'identity:ws-418', projectId: 'p-api', name: 'api-deps', path: '/work/api-deps', branch: 'chore/bump-deps' }
  assert.deepEqual(await at({ workspaceId: 'identity:ws-418', branch: 'chore/bump-deps', displayName: 'api-deps', terminals: [] }), ok(listed))
  const elsewhere = [null, { branch: 'x', displayName: 'x', terminals: [] }, { workspaceId: 'identity:ws-ssh', branch: 'feat/x', displayName: 'x', terminals: [] }]
  for (const context of elsewhere) assert.deepEqual(await at(context), ok(null))
})

test('a removed event hides the workspace by its list id, never by its raw id, until the list agrees', async () => {
  const m = await mountOrca({ results: { 'workspace.list': list } })
  const w = createWorkspaces(m.orca)
  w.subscribe(() => {})
  await m.worker.emit('workspace.removed', removed412)
  assert.deepEqual(idsOf(await w.local()), ['identity:ws-418'])
  // A raw id that happens to equal a list id.
  await m.worker.emit('workspace.removed', { workspaceId: 'identity:ws-418', kind: 'worktree', path: '/work/elsewhere' })
  assert.deepEqual(idsOf(await w.local()), ['identity:ws-418'])
})

test('a hidden id is forgotten once the list drops it, and a created event brings it back at once', async () => {
  const m = await mountOrca({ results: { 'workspace.list': list } })
  const w = createWorkspaces(m.orca)
  const ids = async () => idsOf(await w.local())

  await m.worker.emit('workspace.removed', removed412)
  m.host.respond('workspace.list', { ...list, workspaces: list.workspaces.slice(1) })
  assert.deepEqual(await ids(), ['identity:ws-418'])
  m.host.respond('workspace.list', list)
  assert.deepEqual(await ids(), ['identity:ws-412', 'identity:ws-418'])

  await m.worker.emit('workspace.removed', removed412)
  await m.worker.emit('workspace.created', { ...removed412, branch: 'fix/cache-eviction' })
  assert.deepEqual(await ids(), ['identity:ws-412', 'identity:ws-418'])
})

test('subscribers hear created and removed, and changed only when the focused branch differs from the listed one', async () => {
  const m = await mountOrca({ results: { 'workspace.list': list } })
  const w = createWorkspaces(m.orca)
  let heard = 0
  const stop = w.subscribe(() => {
    heard += 1
  })
  await w.local()
  await m.worker.emit('workspace.created', { workspaceId: 'raw-ws-9', workspaceListId: 'identity:ws-9', kind: 'worktree', path: '/work/api-new', branch: 'feat/new' })
  assert.equal(heard, 1)
  await m.worker.emit('workspace.changed', changedTo('identity:ws-412', 'fix/cache-eviction'))
  assert.equal(heard, 1)
  await m.worker.emit('workspace.changed', changedTo('identity:ws-412', 'fix/other'))
  assert.equal(heard, 2)
  await m.worker.emit('workspace.changed', { context: null })
  await m.worker.emit('workspace.changed', changedTo('identity:ws-ssh', 'feat/other'))
  assert.equal(heard, 2)
  stop()
  await m.worker.emit('workspace.removed', removed412)
  assert.equal(heard, 2)
})

test('a workspace listed without a branch does not count as changed while its context names none', async () => {
  const detached = { workspaces: [row('identity:ws-409', 'local', null)], truncated: false }
  const m = await mountOrca({ results: { 'workspace.list': detached } })
  const w = createWorkspaces(m.orca)
  let heard = 0
  w.subscribe(() => {
    heard += 1
  })
  await w.local()
  await m.worker.emit('workspace.changed', changedTo('identity:ws-409', ''))
  assert.equal(heard, 0)
  await m.worker.emit('workspace.changed', changedTo('identity:ws-409', 'fix/login-timeout'))
  assert.equal(heard, 1)
})

test('a host that does not answer is a refusal; a truncated list is logged once', async () => {
  const unanswered = () => {
    throw hostError('unavailable')
  }
  const down = await mountOrca({ results: { 'workspace.list': unanswered, 'project.list': unanswered, 'workspace.readContext': unanswered } })
  const w = createWorkspaces(down.orca)
  for (const answer of [await w.local(), await w.projects(), await w.focused()]) assert.deepEqual(answer, refuse('host-unavailable'))
  const contextless = await mountOrca({ results: { 'workspace.list': list, 'workspace.readContext': unanswered } })
  assert.deepEqual(await createWorkspaces(contextless.orca).focused(), refuse('host-unavailable'))
  const listless = await mountOrca({ results: { 'workspace.readContext': changedTo('identity:ws-412', 'fix/cache-eviction').context } })
  assert.deepEqual(await createWorkspaces(listless.orca).focused(), refuse('host-unavailable'))
  const big = await mountOrca({ results: { 'workspace.list': { ...list, truncated: true } } })
  const b = createWorkspaces(big.orca)
  await b.local()
  await b.local()
  assert.deepEqual(big.worker.logs, ['workspace.list was truncated at 500 rows; some workspaces are not watched'])
})

test('open asks Orca with the list id and maps a failure to a refusal', async () => {
  const m = await mountOrca({ results: { 'workspace.open': { opened: true } } })
  assert.deepEqual(await createWorkspaces(m.orca).open('identity:ws-412'), ok(undefined))
  assert.deepEqual(m.host.callsOf('workspace.open'), [{ workspaceId: 'identity:ws-412' }])
  const down = await mountOrca({})
  assert.deepEqual(await createWorkspaces(down.orca).open('identity:ws-412'), refuse('unavailable'))
})
