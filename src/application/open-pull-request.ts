import { parsePullRequestKey, pullRequestUrl } from '../domain/queue.ts'
import { type OrcaBrowser, type Result, refuse, type Workspaces } from './ports.ts'

/** Opens a pull request, whoever's it is, in Orca's own browser, beside the focused workspace. */
export function createPullRequestOpener({ workspaces, browser }: { workspaces: Workspaces; browser: OrcaBrowser }): (pullRequest: string) => Promise<Result<void>> {
  return async (pullRequest) => {
    const ref = parsePullRequestKey(pullRequest)
    if (!ref) return refuse('no-pull-request')
    const focused = await workspaces.focused()
    if (!focused.ok) return focused
    return focused.value ? browser.openPullRequest(pullRequestUrl(ref), focused.value.id) : refuse('no-workspace')
  }
}
