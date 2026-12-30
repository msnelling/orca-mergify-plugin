import { type RepositoryRef, repositoryKey } from '../domain/queue.ts'
import { type LocalProject, type LocalWorkspace, ok, type PullRequestLocator, type Result, type Workspaces } from './ports.ts'

/** Null when no workspace is focused, or the focused one has no GitHub repository; undefined while that is not known. */
export type CurrentRepository = RepositoryRef | null | undefined
/** The GitHub repository of the focused workspace. */
export type CurrentRepositoryWatch = {
  held(): CurrentRepository
  /**
   * Looks up the focused workspace's repository. A refused lookup keeps what is held, and an answer that
   * comes after a later call is dropped. While disconnected nothing is looked up, and nothing held.
   */
  follow(): Promise<void>
  /** Tells of each change of repository. */
  subscribe(listener: () => void): () => void
}

/** Where to ask which repository a workspace holds: at its project, as its workspaces are checkouts of the same one. */
export function lookupPath({ path, projectId }: LocalWorkspace, projects: readonly LocalProject[]): string {
  return projects.find(({ id }) => id === projectId)?.path ?? path
}

function isSame(a: CurrentRepository, b: CurrentRepository): boolean {
  return a && b ? repositoryKey(a) === repositoryKey(b) : a === b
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

  async function lookUp(): Promise<Result<RepositoryRef | null>> {
    const focused = await workspaces.focused()
    if (!focused.ok) return focused
    if (focused.value === null) return ok(null)
    const projects = await workspaces.projects()
    if (!projects.ok) return projects
    const located = await locator.repository(lookupPath(focused.value, projects.value))
    return located.ok ? ok(located.value?.repository ?? null) : located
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
