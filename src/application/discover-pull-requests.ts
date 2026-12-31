import { hasStay, pullRequestKey, type PullRequestState, type RepositoryRef, repositoryKey } from '../domain/queue.ts'
import { lookupPath } from './current-repository.ts'
import { type LocalProject, type LocalWorkspace, type LocatedRepository, ok, type PullRequestLocator, type Refusal, type Result, type TrackedPullRequest, type TrackingState, type Workspaces } from './ports.ts'
import { pullRequestOf } from './workspace-pull-request.ts'

export type Rows = TrackingState['pullRequests']
/** What is answered when a pull request can no longer be asked about: no checkout of its repository is left. */
export type FreshState = PullRequestState | 'out-of-reach' | null
export type Discovery = {
  /** The pull requests to follow, those that were tracked with what had been learnt of their stay in the queue. */
  rows: Rows
  /** By key, the repositories checked out here. */
  repositories: ReadonlyMap<string, LocatedRepository>
  listedWorkspaces: ReadonlySet<string>
  /**
   * What GitHub says of a pull request now, asked from its own workspace or else from any checkout of
   * its repository. Its last known state when the answer is about another
   * pull request; null when a lookup was refused, so that a later refresh can ask again.
   */
  freshState(row: TrackedPullRequest): Promise<FreshState>
}
export type PullRequestDiscovery = {
  /** Refused when Orca did not list where to look; `report` hears of each lookup that was refused. A full one forgets the lookups before. */
  discover(tracked: Rows, options: { full: boolean; report: (refusal: Refusal) => void }): Promise<Result<Discovery>>
}

type Report = (refusal: Refusal) => void
/** Null is a path that is not a GitHub repository; undefined, one whose lookup was refused. */
type RepositoriesByPath = Map<string, LocatedRepository | null | undefined>
/** By workspace id, the checked-out branch whose pull request could not be looked up. */
type UnansweredBranches = Map<string, string>

/** Each answer costs a run of `gh`, so what is on show may lag GitHub by this much. */
const SHOWN_FACTS_MAX_AGE_MS = 60_000

/** Whether the path is known to hold the repository with this key. */
function isCheckoutOf(located: RepositoriesByPath, path: string, key: string): boolean {
  const own = located.get(path)
  return own != null && repositoryKey(own.repository) === key
}

function byKey(located: RepositoriesByPath): Map<string, LocatedRepository> {
  return new Map([...located.values()].flatMap((own) => (own ? [[repositoryKey(own.repository), own]] : [])))
}

/**
 * The rows that outlast a refresh which may not find them again: a stay in the queue is followed to
 * its end, and a departure stays on show, whatever became of the workspace; any other row lasts only
 * while the lookup for its branch could not answer.
 */
function carriedOver(rows: Rows, unanswered: UnansweredBranches): Rows {
  return Object.fromEntries(
    Object.entries(rows).filter(([, { standing, workspaceId, branch }]) => hasStay(standing) || unanswered.get(workspaceId) === branch)
  )
}

/** Finds the pull requests to follow, by what is checked out here. How they stand in the queue is for the watch to learn. */
export function createPullRequestDiscovery({ locator, workspaces, focused }: {
  locator: PullRequestLocator
  workspaces: Workspaces
  /** The repository on show, if one is. */
  focused: () => RepositoryRef | null
}): PullRequestDiscovery {
  /** Asked once per path that `lookupPath` answers, so once per project. */
  async function locateRepositories(projects: LocalProject[], local: LocalWorkspace[], report: Report): Promise<RepositoriesByPath> {
    /** By path, the path whose lookup answers for it. */
    const askedAt = new Map(projects.map(({ path }) => [path, path]))
    for (const workspace of local) {
      if (!askedAt.has(workspace.path)) askedAt.set(workspace.path, lookupPath(workspace, projects))
    }
    const asked = await Promise.all([...new Set(askedAt.values())].map(async (path) => ({ path, lookup: await locator.repository(path) })))
    const answers: RepositoriesByPath = new Map()
    for (const { path, lookup } of asked) {
      if (!lookup.ok) report(lookup.refusal)
      answers.set(path, lookup.ok ? lookup.value : undefined)
    }
    return new Map([...askedAt].map(([path, source]) => [path, answers.get(source)]))
  }

  /**
   * How old an answer about the workspace's pull request may be. Checks move on by themselves, so those of the open
   * pull requests on show are kept up to date; anything else is asked about again by a full refresh only.
   */
  function maxAgeOf(workspace: Pick<LocalWorkspace, 'id' | 'branch'>, repository: RepositoryRef, tracked: Rows): number | undefined {
    const shown = focused()
    if (!shown || repositoryKey(shown) !== repositoryKey(repository)) return undefined
    const row = pullRequestOf(workspace, Object.values(tracked))
    return row?.state === 'open' || row?.state === 'draft' ? SHOWN_FACTS_MAX_AGE_MS : undefined
  }

  /** A row already tracked keeps what has been learnt about its stay in the queue. */
  async function locatePullRequests(local: LocalWorkspace[], located: RepositoriesByPath, tracked: Rows, report: Report): Promise<{ found: Rows; unanswered: UnansweredBranches }> {
    const found: Rows = {}
    const unanswered: UnansweredBranches = new Map()
    const answerable = local.flatMap(({ id, projectId, path, branch }) => {
      const own = located.get(path)
      if (branch === null || own === null) return []
      if (own === undefined) {
        unanswered.set(id, branch)
        return []
      }
      return [{ id, projectId, path, branch, own }]
    })
    const asked = await Promise.all(answerable.map(async (workspace) => ({ ...workspace, lookup: await locator.pullRequest(workspace.path, workspace.branch, { maxAgeMs: maxAgeOf(workspace, workspace.own.repository, tracked) }) })))
    // In list order, whichever answered first: of two workspaces on one pull request, the last has its row.
    for (const { id, projectId, branch, own, lookup } of asked) {
      if (!lookup.ok) {
        unanswered.set(id, branch)
        report(lookup.refusal)
        continue
      }
      const pullRequest = lookup.value
      if (pullRequest === null) continue
      const { number, headBranch: _, ...told } = pullRequest
      const ref = { repository: own.repository, number }
      const key = pullRequestKey(ref)
      const { standing, readiness, failedTests }: Pick<TrackedPullRequest, 'standing' | 'readiness' | 'failedTests'> = tracked[key] ?? { standing: { kind: 'not-queued' }, readiness: null, failedTests: [] }
      found[key] = { ref, workspaceId: id, projectId, branch, ...told, standing, readiness, failedTests }
    }
    return { found, unanswered }
  }

  async function freshState({ ref, workspaceId, branch, state }: TrackedPullRequest, local: LocalWorkspace[], located: RepositoriesByPath, report: Report): Promise<FreshState> {
    const own = local.filter(({ id }) => id === workspaceId).map(({ path }) => path)
    const checkout = [...own, ...located.keys()].find((path) => isCheckoutOf(located, path, repositoryKey(ref.repository)))
    // A path whose repository is unknown might have been the one to ask.
    if (checkout === undefined) return [...located.values()].includes(undefined) ? null : 'out-of-reach'
    const lookup = await locator.pullRequest(checkout, branch, { maxAgeMs: 0 })
    if (!lookup.ok) {
      report(lookup.refusal)
      return null
    }
    return lookup.value?.number === ref.number ? lookup.value.state : state
  }

  return {
    discover: async (tracked, { full, report }) => {
      if (full) locator.forget()
      const listed = await workspaces.local()
      if (!listed.ok) return listed
      const listedProjects = await workspaces.projects()
      if (!listedProjects.ok) return listedProjects
      const local = listed.value
      const located = await locateRepositories(listedProjects.value, local, report)
      const { found, unanswered } = await locatePullRequests(local, located, tracked, report)
      return ok({
        rows: { ...carriedOver(tracked, unanswered), ...found },
        repositories: byKey(located),
        listedWorkspaces: new Set(local.map(({ id }) => id)),
        freshState: (row) => freshState(row, local, located, report)
      })
    }
  }
}
