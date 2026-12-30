import { assert, test } from 'orca/testing'
import { fakeStore, fakeWorkspaces } from './fakes.ts'
import { createPullRequestOpener } from './open-pull-request.ts'
import { ok, refuse } from './ports.ts'
import { stored409Left, ws412 } from './watch-harness.ts'

function make() {
  const opened: string[][] = []
  const workspaces = fakeWorkspaces()
  workspaces.focused = async () => ok(ws412)
  const browser = {
    openPullRequest: async (url: string, workspaceId: string) => {
      opened.push([url, workspaceId])
      return ok(undefined)
    }
  }
  return { opened, workspaces, open: createPullRequestOpener({ store: fakeStore(stored409Left), workspaces, browser }) }
}

test('a tracked pull request opens beside the focused workspace', async () => {
  const { open, opened } = make()
  assert.deepEqual(await open('acme/api#409'), ok(undefined))
  assert.deepEqual(opened, [['https://github.com/acme/api/pull/409', ws412.id]])
})

test('one that is not tracked, or no workspace to open it beside, is refused', async () => {
  const { open, opened, workspaces } = make()
  assert.deepEqual(await open('acme/api#1'), refuse('no-pull-request'))
  workspaces.focused = async () => ok(null)
  assert.deepEqual(await open('acme/api#409'), refuse('no-workspace'))
  workspaces.focused = async () => refuse('host-unavailable')
  assert.deepEqual(await open('acme/api#409'), refuse('host-unavailable'))
  assert.deepEqual(opened, [])
})
