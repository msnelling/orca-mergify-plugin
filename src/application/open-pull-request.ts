import { type OrcaBrowser, type Result, refuse, type TrackingStore, type Workspaces } from './ports.ts'

/** Opens a tracked pull request in Orca's own browser, beside the focused workspace. */
export function createPullRequestOpener(deps: { store: TrackingStore; workspaces: Workspaces; browser: OrcaBrowser }): (pullRequest: string) => Promise<Result<void>> {
  const { store, workspaces, browser } = deps
  return async (pullRequest) => {
    const row = (await store.load()).pullRequests[pullRequest]
    if (!row) return refuse('no-pull-request')
    const focused = await workspaces.focused()
    if (!focused.ok) return focused
    return focused.value ? browser.openPullRequest(row.url, focused.value.id) : refuse('no-workspace')
  }
}
