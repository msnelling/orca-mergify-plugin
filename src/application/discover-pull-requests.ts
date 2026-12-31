import { hasStay, pullRequestKey, type PullRequestRef, type PullRequestState, type RepositoryRef, repositoryKey } from '../domain/queue.ts'
import { lookupPath } from './current-repository.ts'
import { type LocalProject, type LocalWorkspace, type LocatedPullRequest, type LocatedRepository, ok, type PullRequestAuthors, type PullRequestLocator, type Refusal, type Result, type TrackedPullRequest, type TrackingState, type Workspaces } from './ports.ts'
import { pullRequestOf } from './workspace-pull-request.ts'

export type Rows = TrackingState['pullRequests']
/** What is answered when a pull request can no longer be asked about: no checkout of its repository is left. */
export type FreshState = PullRequestState | 'out-of-reach' | null
/** What was held before: the pull requests that are followed, and those of others. */
export type Known = { tracked: Rows; others: Rows }
export type Discovery = {
  /** The pull requests to follow, those that were tracked with what had been learnt of their stay in the queue. */
  rows: Rows
  /** The other open ones, with how they were last known to stand. Null unless they are to be shown. */
  others: Rows | null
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
  discover(known: Known, options: { full: boolean; report: (refusal: Refusal) => void }): Promise<Result<Discovery>>
}

type Report = (refusal: Refusal) => void
/** Null is a path that is not a GitHub repository; undefined, one whose lookup was refused. */
type RepositoriesByPath = Map<string, LocatedRepository | null | undefined>
/** By workspace id, the checked-out branch whose pull request could not be looked up. */
type UnansweredBranches = ReadonlyMap<string, string>
/** By key, each repository with one of the paths it is checked out at. */
type Checkouts = ReadonlyMap<string, LocatedRepository & { path: string }>
/** By repository key, its open pull requests, where they could be listed. */
type OpenLists = ReadonlyMap<string, LocatedPullRequest[]>
type WorkspaceLink = Pick<TrackedPullRequest, 'workspaceId' | 'projectId'>

const NO_WORKSPACE: WorkspaceLink = { workspaceId: null, projectId: null }

/** Each answer costs a run of `gh`, so what is on show may lag GitHub by this much. */
const SHOWN_FACTS_MAX_AGE_MS = 60_000

/** Whether the path is known to hold the repository with this key. */
function isCheckoutOf(located: RepositoriesByPath, path: string, key: string): boolean {
  const own = located.get(path)
  return own != null && repositoryKey(own.repository) === key
}

function checkoutsOf(located: RepositoriesByPath): Checkouts {
  const checkouts = new Map<string, LocatedRepository & { path: string }>()
  for (const [path, own] of located) {
    const key = own && repositoryKey(own.repository)
    if (key && !checkouts.has(key)) checkouts.set(key, { ...own, path })
  }
  return checkouts
}

/** A row already tracked keeps what has been learnt about its stay in the queue. */
function rowOf(repository: RepositoryRef, { number, headBranch, ...told }: LocatedPullRequest, { workspaceId, projectId }: WorkspaceLink, tracked: Rows): [string, TrackedPullRequest] {
  const ref = { repository, number }
  const key = pullRequestKey(ref)
  const { standing, readiness, failedTests }: Pick<TrackedPullRequest, 'standing' | 'readiness' | 'failedTests'> = tracked[key] ?? { standing: { kind: 'not-queued' }, readiness: null, failedTests: [] }
  return [key, { ref, workspaceId, projectId, branch: headBranch, ...told, standing, readiness, failedTests }]
}

function rowsWhere(rows: Rows, isKept: (row: TrackedPullRequest, key: string) => boolean): Rows {
  return Object.fromEntries(Object.entries(rows).filter(([key, row]) => isKept(row, key)))
}

/**
 * The followed rows that outlast a refresh which may not find them again: a stay in the queue is followed to
 * its end, and a departure stays on show, whatever became of the workspace; any other row lasts only
 * while the lookup that would find it could not answer.
 */
function carriedOver(rows: Rows, isUnanswered: (row: TrackedPullRequest) => boolean): Rows {
  return rowsWhere(rows, (row) => hasStay(row.standing) || isUnanswered(row))
}

/** The listed pull requests, with what is held of them and of their workspaces. */
function rowsIn(lists: OpenLists, checkouts: Checkouts, links: Readonly<Record<string, WorkspaceLink>>, held: Rows): Rows {
  return Object.fromEntries(
    [...checkouts].flatMap(([key, { repository }]) =>
      (lists.get(key) ?? []).map((pullRequest) => rowOf(repository, pullRequest, links[pullRequestKey({ repository, number: pullRequest.number })] ?? NO_WORKSPACE, held))
    )
  )
}

/** Finds the pull requests to follow: those checked out here, and those the user has opened in the same repositories. How they stand in the queue is for the watch to learn. */
export function createPullRequestDiscovery({ locator, workspaces, focused, includesOthers }: {
  locator: PullRequestLocator
  workspaces: Workspaces
  /** The repository on show, if one is. */
  focused: () => RepositoryRef | null
  /** Whether the pull requests of others are to be shown too. */
  includesOthers: () => Promise<boolean>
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
   * How old an answer about what is open may be. Checks move on by themselves, so those of the repository
   * on show are kept up to date; anything else is asked about again by a full refresh only.
   */
  function maxAgeIn(repository: RepositoryRef): number | undefined {
    const shown = focused()
    return shown && repositoryKey(shown) === repositoryKey(repository) ? SHOWN_FACTS_MAX_AGE_MS : undefined
  }

  /** Only what is open changes: as last heard, or by the list, which can have one that was opened since. */
  function maxAgeOf(workspace: Pick<LocalWorkspace, 'id' | 'branch'>, repository: RepositoryRef, tracked: Rows, lists: OpenLists): number | undefined {
    const row = pullRequestOf(workspace, Object.values(tracked))
    const isListed = lists.get(repositoryKey(repository))?.some(({ headBranch }) => headBranch === workspace.branch)
    return row?.state === 'open' || row?.state === 'draft' || isListed ? maxAgeIn(repository) : undefined
  }

  async function listOpen(from: PullRequestAuthors, checkouts: Checkouts, report: Report): Promise<OpenLists> {
    const asked = await Promise.all([...checkouts].map(async ([key, { path, repository }]) => ({ key, lookup: await locator.openPullRequests(path, { from, maxAgeMs: maxAgeIn(repository) }) })))
    const lists = new Map<string, LocatedPullRequest[]>()
    for (const { key, lookup } of asked) {
      if (lookup.ok) lists.set(key, lookup.value)
      else report(lookup.refusal)
    }
    return lists
  }

  async function locatePullRequests(local: LocalWorkspace[], located: RepositoriesByPath, tracked: Rows, lists: OpenLists, report: Report): Promise<{ found: Rows; unanswered: UnansweredBranches }> {
    const found: Rows = {}
    const unanswered = new Map<string, string>()
    const answerable = local.flatMap(({ id, projectId, path, branch }) => {
      const own = located.get(path)
      if (branch === null || own === null) return []
      if (own === undefined) {
        unanswered.set(id, branch)
        return []
      }
      return [{ id, projectId, path, branch, own }]
    })
    const asked = await Promise.all(answerable.map(async (workspace) => ({ ...workspace, lookup: await locator.pullRequest(workspace.path, workspace.branch, { maxAgeMs: maxAgeOf(workspace, workspace.own.repository, tracked, lists) }) })))
    // In list order, whichever answered first: of two workspaces on one pull request, the last has its row.
    for (const { id, projectId, branch, own, lookup } of asked) {
      if (!lookup.ok) {
        unanswered.set(id, branch)
        report(lookup.refusal)
        continue
      }
      if (lookup.value === null) continue
      const [key, row] = rowOf(own.repository, lookup.value, { workspaceId: id, projectId }, tracked)
      found[key] = row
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
    discover: async ({ tracked, others }, { full, report }) => {
      if (full) locator.forget()
      const listed = await workspaces.local()
      if (!listed.ok) return listed
      const listedProjects = await workspaces.projects()
      if (!listedProjects.ok) return listedProjects
      const local = listed.value
      const located = await locateRepositories(listedProjects.value, local, report)
      const checkouts = checkoutsOf(located)
      const [mine, everyones] = await Promise.all([listOpen('me', checkouts, report), (await includesOthers()) ? listOpen('everyone', checkouts, report) : null])
      const { found, unanswered } = await locatePullRequests(local, located, tracked, mine, report)
      /** A repository that is not known to be checked out may be at a path whose lookup was refused. */
      const isMissingFrom = (lists: OpenLists, { repository }: PullRequestRef) => (checkouts.has(repositoryKey(repository)) ? !lists.has(repositoryKey(repository)) : [...located.values()].includes(undefined))
      const carried = carriedOver(tracked, ({ ref, workspaceId, branch }) => (workspaceId === null ? isMissingFrom(mine, ref) : unanswered.get(workspaceId) === branch))
      const rows = { ...carried, ...rowsIn(mine, checkouts, carried, tracked), ...found }
      const open = everyones && { ...rowsWhere(others, ({ ref }) => isMissingFrom(everyones, ref)), ...rowsIn(everyones, checkouts, {}, { ...others, ...tracked }) }
      return ok({
        rows,
        others: open && rowsWhere(open, (_, key) => !(key in rows)),
        repositories: checkouts,
        listedWorkspaces: new Set(local.map(({ id }) => id)),
        freshState: (row) => freshState(row, local, located, report)
      })
    }
  }
}
