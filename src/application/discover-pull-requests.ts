import { hasStay, pullRequestKey, type PullRequestRef, type PullRequestState, type RepositoryRef, repositoryKey } from '../domain/queue.ts'
import { lookupPath } from './current-repository.ts'
import { type LocalProject, type LocalWorkspace, type LocatedPullRequest, type LocatedRepository, ok, type PullRequestLocator, type Refusal, type Result, type TrackedPullRequest, type TrackingState, type Workspaces } from './ports.ts'
import { pullRequestOf } from './workspace-pull-request.ts'

export type Rows = TrackingState['pullRequests']
/** By key, the repositories checked out here. */
export type LocalRepositories = ReadonlyMap<string, LocatedRepository>
/** 'out-of-reach' when no checkout of its repository is left: it is no longer followed. Null when a lookup was refused, so that a later refresh can ask again. */
export type FreshState = PullRequestState | 'out-of-reach' | null
/** What was held before: the pull requests that are followed, and those of others. */
export type Known = { tracked: Rows; others: Rows }
export type Discovery = {
  /** The pull requests to follow, those that were tracked with what had been learnt of their stay in the queue. */
  rows: Rows
  /** The other open ones of the repository on show, which is told by key, with how they were last known to stand. Null unless they are to be shown. */
  others: { repository: string; rows: Rows } | null
  repositories: LocalRepositories
  listedWorkspaces: ReadonlySet<string>
  /** What GitHub says of a pull request now; its last known state when there is no such pull request. */
  freshState(row: TrackedPullRequest): Promise<FreshState>
}
type Report = (refusal: Refusal) => void
export type PullRequestDiscovery = {
  /** Refused when Orca did not tell where to look; `report` hears of each lookup that was refused. A full one forgets the lookups before. */
  discover(known: Known, options: { full: boolean; report: Report }): Promise<Result<Discovery>>
}

/** Null is a path that is not a GitHub repository; undefined, one whose lookup was refused. */
type RepositoriesByPath = Map<string, LocatedRepository | null | undefined>
/** By workspace id, the checked-out branch whose pull request could not be looked up. */
type UnansweredBranches = ReadonlyMap<string, string>
/** By repository key, the open pull requests of the user, where they could be listed. */
type OpenLists = ReadonlyMap<string, LocatedPullRequest[]>
/**
 * How old an answer about what is open in a repository may be. Checks move on by themselves, so those of the one
 * on show are kept up to date; anything else is asked about again by a full refresh only.
 */
type MaxAge = (repository: RepositoryRef) => number | undefined
type WorkspaceLink = Pick<TrackedPullRequest, 'workspaceId' | 'projectId'>

const NO_WORKSPACE: WorkspaceLink = { workspaceId: null, projectId: null }

/** Each answer costs a run of `gh`, so what is on show may lag GitHub by this much. */
const SHOWN_FACTS_MAX_AGE_MS = 60_000

function byKey(located: RepositoriesByPath): LocalRepositories {
  return new Map([...located.values()].flatMap((own) => (own ? [[repositoryKey(own.repository), own]] : [])))
}

/** A row already tracked keeps what has been learnt about its stay in the queue. */
function rowOf(repository: RepositoryRef, { number, headBranch, ...told }: LocatedPullRequest, { workspaceId, projectId }: WorkspaceLink, tracked: Rows): [string, TrackedPullRequest] {
  const ref = { repository, number }
  const key = pullRequestKey(ref)
  const { standing, readiness, failedTests }: Pick<TrackedPullRequest, 'standing' | 'readiness' | 'failedTests'> = tracked[key] ?? { standing: { kind: 'not-queued' }, readiness: null, failedTests: [] }
  return [key, { ref, workspaceId, projectId, branch: headBranch, ...told, standing, readiness, failedTests }]
}

export function rowsWhere(rows: Rows, isKept: (row: TrackedPullRequest, key: string) => boolean): Rows {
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
function rowsFrom(list: readonly LocatedPullRequest[], repository: RepositoryRef, links: Readonly<Record<string, WorkspaceLink>>, held: Rows): Rows {
  return Object.fromEntries(list.map((pullRequest) => rowOf(repository, pullRequest, links[pullRequestKey({ repository, number: pullRequest.number })] ?? NO_WORKSPACE, held)))
}

/** Whether what was heard of the workspace's pull request can be out of date: only what is open changes, as last heard, or by the list, which can have one that was opened since. */
function mayHaveChanged(workspace: Pick<LocalWorkspace, 'id' | 'branch'>, repository: RepositoryRef, tracked: Rows, lists: OpenLists): boolean {
  const state = pullRequestOf(workspace, Object.values(tracked))?.state
  const isListed = lists.get(repositoryKey(repository))?.some(({ headBranch }) => headBranch === workspace.branch) ?? false
  return state === 'open' || state === 'draft' || isListed
}

/** Finds the pull requests to follow: those checked out here, and those the user has opened in the same repositories. How they stand in the queue is for the watch to learn. */
export function createPullRequestDiscovery({ locator, workspaces, includesOthers }: {
  locator: PullRequestLocator
  workspaces: Workspaces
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

  async function listOwn(repositories: LocalRepositories, maxAgeIn: MaxAge, report: Report): Promise<OpenLists> {
    const asked = await Promise.all([...repositories].map(async ([key, { repository }]) => ({ key, lookup: await locator.openPullRequests(repository, { from: 'me', maxAgeMs: maxAgeIn(repository) }) })))
    const lists = new Map<string, LocatedPullRequest[]>()
    for (const { key, lookup } of asked) {
      if (lookup.ok) lists.set(key, lookup.value)
      else report(lookup.refusal)
    }
    return lists
  }

  async function locatePullRequests(local: LocalWorkspace[], located: RepositoriesByPath, tracked: Rows, lists: OpenLists, maxAgeIn: MaxAge, report: Report): Promise<{ found: Rows; unanswered: UnansweredBranches }> {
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
    const asked = await Promise.all(answerable.map(async (workspace) => ({ ...workspace, lookup: await locator.pullRequest(workspace.path, workspace.branch, { maxAgeMs: mayHaveChanged(workspace, workspace.own.repository, tracked, lists) ? maxAgeIn(workspace.own.repository) : undefined }) })))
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

  /** Those of the repository on show only: no other is shown with them, and each list takes long. Known ones stay while it cannot be read. */
  async function listOthers(shown: RepositoryRef | null, known: Known, report: Report): Promise<Discovery['others']> {
    if (!shown || !(await includesOthers())) return null
    const repository = repositoryKey(shown)
    const lookup = await locator.openPullRequests(shown, { from: 'others', maxAgeMs: SHOWN_FACTS_MAX_AGE_MS })
    if (lookup.ok) return { repository, rows: rowsFrom(lookup.value, shown, {}, { ...known.others, ...known.tracked }) }
    report(lookup.refusal)
    return { repository, rows: rowsWhere(known.others, ({ ref }) => repositoryKey(ref.repository) === repository) }
  }

  /** Brings up to date the rows that no other lookup finds, such as one of someone else that the user has queued. */
  async function askByNumber(rows: Rows, maxAgeIn: MaxAge, report: Report): Promise<Rows> {
    const asked = await Promise.all(Object.values(rows).map(async (row) => ({ row, lookup: await locator.pullRequestByNumber(row.ref, { maxAgeMs: maxAgeIn(row.ref.repository) }) })))
    return Object.fromEntries(
      asked.flatMap(({ row, lookup }) => {
        if (!lookup.ok) report(lookup.refusal)
        return lookup.ok && lookup.value ? [rowOf(row.ref.repository, lookup.value, row, rows)] : []
      })
    )
  }

  async function freshState({ ref, state }: TrackedPullRequest, report: Report): Promise<FreshState> {
    const lookup = await locator.pullRequestByNumber(ref, { maxAgeMs: 0 })
    if (lookup.ok) return lookup.value?.state ?? state
    report(lookup.refusal)
    return null
  }

  return {
    discover: async (known, { full, report }) => {
      const { tracked } = known
      if (full) locator.forget()
      const listed = await workspaces.local()
      if (!listed.ok) return listed
      const listedProjects = await workspaces.projects()
      if (!listedProjects.ok) return listedProjects
      const focused = await workspaces.focused()
      if (!focused.ok) return focused
      const local = listed.value
      const located = await locateRepositories(listedProjects.value, local, report)
      const repositories = byKey(located)
      const shown = (focused.value && located.get(focused.value.path)?.repository) ?? null
      const maxAgeIn: MaxAge = (repository) => (shown && repositoryKey(shown) === repositoryKey(repository) ? SHOWN_FACTS_MAX_AGE_MS : undefined)
      const isOutOfReach = ({ repository }: PullRequestRef) => !repositories.has(repositoryKey(repository))
      /** A repository that is not known to be checked out may be at a path whose lookup was refused. */
      const isAnyUnknown = [...located.values()].includes(undefined)
      const lookUpOwn = async () => {
        const lists = await listOwn(repositories, maxAgeIn, report)
        return { lists, ...(await locatePullRequests(local, located, tracked, lists, maxAgeIn, report)) }
      }
      const [{ lists, found, unanswered }, listedOthers] = await Promise.all([lookUpOwn(), listOthers(shown, known, report)])
      const isUnlisted = (ref: PullRequestRef) => (isOutOfReach(ref) ? isAnyUnknown : !lists.has(repositoryKey(ref.repository)))
      const carried = carriedOver(tracked, ({ ref, workspaceId, branch }) => (workspaceId === null ? isUnlisted(ref) : unanswered.get(workspaceId) === branch))
      const opened = [...repositories].flatMap(([key, { repository }]) => Object.entries(rowsFrom(lists.get(key) ?? [], repository, carried, tracked)))
      const lookedUp = { ...Object.fromEntries(opened), ...found }
      const notFound = rowsWhere(carried, ({ ref, standing }, key) => hasStay(standing) && !(key in lookedUp) && !isOutOfReach(ref))
      const rows = { ...carried, ...(await askByNumber(notFound, maxAgeIn, report)), ...lookedUp }
      return ok({
        rows,
        others: listedOthers && { ...listedOthers, rows: rowsWhere(listedOthers.rows, (_, key) => !(key in rows)) },
        repositories,
        listedWorkspaces: new Set(local.map(({ id }) => id)),
        freshState: async (row) => {
          if (isOutOfReach(row.ref)) return isAnyUnknown ? null : 'out-of-reach'
          return freshState(row, report)
        }
      })
    }
  }
}
