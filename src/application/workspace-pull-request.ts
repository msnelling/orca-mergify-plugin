import type { LocalWorkspace, TrackedPullRequest } from './ports.ts'

/**
 * The current pull request of a workspace. By branch too: a departure stays on show after its workspace has moved to
 * another one. Of several for that branch it is one that has not left the queue over a departed one, which stays on
 * show after being replaced, and otherwise the newest.
 */
export function pullRequestOf(workspace: Pick<LocalWorkspace, 'id' | 'branch'>, rows: readonly TrackedPullRequest[]): TrackedPullRequest | undefined {
  const departed = ({ standing }: TrackedPullRequest) => Number(standing.kind === 'left')
  return rows
    .filter((row) => row.workspaceId === workspace.id && row.branch === workspace.branch)
    .sort((a, b) => departed(a) - departed(b) || b.ref.number - a.ref.number)[0]
}
