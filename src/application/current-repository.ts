import { repositoryKey } from '../domain/queue.ts'
import { type LocalProject, type LocalWorkspace, type LocatedRepository, ok, type PullRequestLocator, type Result, type Workspaces } from './ports.ts'

export type FocusedRepository = LocatedRepository & { workspace: Pick<LocalWorkspace, 'id' | 'branch'> }
/** Null when no workspace is focused, or the focused one has no GitHub repository; undefined while that is not known. */
export type CurrentRepository = FocusedRepository | null | undefined
/** The GitHub repository of the focused workspace, and which workspace that is. */
export type CurrentRepositoryWatch = {
  held(): CurrentRepository
  /**
   * Looks up the focused workspace's repository. A refused lookup keeps what is held, and an answer that
   * comes after a later call is dropped. While disconnected nothing is looked up, and nothing held.
   */
  follow(): Promise<void>
  /** Tells of each change of repository, workspace or branch. */
  subscribe(listener: () => void): () => void
}

/** Where to ask which repository a workspace holds: at its project, as its workspaces are checkouts of the same one. */
export function lookupPath({ path, projectId }: LocalWorkspace, projects: readonly LocalProject[]): string {
  return projects.find(({ id }) => id === projectId)?.path ?? path
}

function isSame(a: CurrentRepository, b: CurrentRepository): boolean {
  if (!a || !b) return a === b
  const isSameWorkspace = a.workspace.id === b.workspace.id && a.workspace.branch === b.workspace.branch
  return isSameWorkspace && repositoryKey(a.repository) === repositoryKey(b.repository) && a.defaultBranch === b.defaultBranch
}

export function createCurrentRepository(deps: { workspaces: Workspaces; locator: PullRequestLocator; isConnected: () => boolean }): CurrentRepositoryWatch {
  const { workspaces, locator, isConnected } = deps
  const listeners = new Set<() => void>()
  let current: CurrentRepository
  /** Counts the lookups, so that only the answer to the latest one is kept. */
  let turn = 0

  function hold(next: CurrentRepository): void {
    if (isSame(current, next)) return
    current = next
    for (const listener of listeners) listener()
  }

  async function lookUp(): Promise<Result<FocusedRepository | null>> {
    const focused = await workspaces.focused()
    if (!focused.ok) return focused
    if (focused.value === null) return ok(null)
    const projects = await workspaces.projects()
    if (!projects.ok) return projects
    const located = await locator.repository(lookupPath(focused.value, projects.value))
    if (!located.ok || located.value === null) return located.ok ? ok(null) : located
    const { id, branch } = focused.value
    return ok({ ...located.value, workspace: { id, branch } })
  }

  return {
    held: () => current,
    follow: async () => {
      const own = ++turn
      if (!isConnected()) {
        hold(undefined)
        return
      }
      const found = await lookUp()
      if (own === turn && found.ok) hold(found.value)
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
}
