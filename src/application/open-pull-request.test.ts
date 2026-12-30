import { assert, test } from 'orca/testing'
import { fakeWorkspaces } from './fakes.ts'
import { createPullRequestOpener } from './open-pull-request.ts'
import { ok, refuse } from './ports.ts'
import { ws412 } from './watch-harness.ts'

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
  return { opened, workspaces, open: createPullRequestOpener({ workspaces, browser }) }
}

test('a pull request, whoever it is from, opens beside the focused workspace', async () => {
  const { open, opened } = make()
  assert.deepEqual(await open('acme/api#409'), ok(undefined))
  assert.deepEqual(opened, [['https://github.com/acme/api/pull/409', ws412.id]])
})

test('what does not name a pull request, or no workspace to open it beside, is refused', async () => {
  const { open, opened, workspaces } = make()
  for (const key of ['', 'acme/api', 'acme/api#0', 'acme/api#1/../..', 'acme/a?b#1', 'https://example.invalid/a#1']) assert.deepEqual(await open(key), refuse('no-pull-request'))
  workspaces.focused = async () => ok(null)
  assert.deepEqual(await open('acme/api#409'), refuse('no-workspace'))
  workspaces.focused = async () => refuse('host-unavailable')
  assert.deepEqual(await open('acme/api#409'), refuse('host-unavailable'))
  assert.deepEqual(opened, [])
})
