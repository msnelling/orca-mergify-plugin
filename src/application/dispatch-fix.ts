import { type BriefInput, canDispatch, composeBrief, type FixDispatch, type FixTarget, fixTargetKey, fixWorkspaceName } from '../domain/fix-dispatch.ts'
import { type RepositoryRef, repositoryKey } from '../domain/queue.ts'
import {
  type FixAgentLauncher,
  type LocalProject,
  ok,
  type PullRequestLocator,
  type Result,
  refuse,
  type TestHealth,
  type TrackingStore,
  type Workspaces
} from './ports.ts'

export type FixDispatcher = {
  /** A null project is the first local one of the target's repository. */
  dispatch(target: FixTarget, projectId: string | null): Promise<Result<FixDispatch>>
  clear(key: string): Promise<void>
}

type FixProject = { project: LocalProject; defaultBranch: string }
type Evidence = Pick<BriefInput, 'verdict' | 'failures'>

export function createFixDispatcher(deps: {
  testHealth: TestHealth
  launcher: FixAgentLauncher
  workspaces: Workspaces
  locator: PullRequestLocator
  store: TrackingStore
  /** Read at each dispatch, so that it follows the settings as they are then. */
  preferences: () => Promise<{ agent: string; asDraft: boolean }>
  refresh: () => Promise<void>
}): FixDispatcher {
  const { testHealth, launcher, workspaces, locator, store, refresh } = deps
  /** The targets being dispatched at: the store knows of a dispatch only once its workspace exists. */
  const inFlight = new Set<string>()

  async function findProject(repository: RepositoryRef, projectId: string | null): Promise<Result<FixProject>> {
    const projects = await workspaces.projects()
    if (!projects.ok) return projects
    const wanted = repositoryKey(repository)
    let refused: Result<never> | null = null
    for (const project of projects.value) {
      if (projectId !== null && project.id !== projectId) continue
      const lookup = await locator.repository(project.path)
      if (!lookup.ok) {
        refused ??= lookup
        continue
      }
      if (lookup.value && repositoryKey(lookup.value.repository) === wanted) return ok({ project, defaultBranch: lookup.value.defaultBranch })
    }
    return refused ?? refuse('no-project')
  }

  /** What Mergify knows about a test. The brief does without whatever it will not say; it knows nothing of a check. */
  async function evidenceFor(target: FixTarget): Promise<Evidence> {
    if (target.kind === 'check') return { verdict: null, failures: [] }
    const { repository, testName, testId } = target
    const verdicts = await testHealth.verdicts(repository, [testName])
    const samples = testId === null ? null : await testHealth.failures(repository, testId)
    const tests = verdicts.ok ? verdicts.value : []
    return { verdict: tests.find((test) => test.testId === testId) ?? tests[0] ?? null, failures: samples?.ok ? samples.value : [] }
  }

  async function launchAt(key: string, target: FixTarget, projectId: string | null): Promise<Result<FixDispatch>> {
    const found = await findProject(target.kind === 'test' ? target.repository : target.pullRequest.repository, projectId)
    if (!found.ok) return found
    const { project, defaultBranch } = found.value
    if (defaultBranch === '') return refuse('no-default-branch')
    const { agent, asDraft } = await deps.preferences()
    const brief = composeBrief({ target, defaultBranch, asDraft, ...(await evidenceFor(target)) })
    const launched = await launcher.launch({ projectId: project.id, name: fixWorkspaceName(target), baseBranch: defaultBranch, agent, brief })
    if (!launched.ok) return launched
    const { workspaceId, branch, agentStarted } = launched.value
    const dispatch: FixDispatch = { key, target, workspaceId, branch, agentStarted, workspaceSeen: false }
    await store.update((latest) => ({ ...latest, dispatches: [...latest.dispatches, dispatch] }))
    await refresh()
    return ok(dispatch)
  }

  return {
    dispatch: async (target, projectId) => {
      const key = fixTargetKey(target)
      if (inFlight.has(key)) return refuse('duplicate-dispatch')
      // Claimed before the first await, so that a second press cannot pass the check as well.
      inFlight.add(key)
      try {
        if (!canDispatch((await store.load()).dispatches, target)) return refuse('duplicate-dispatch')
        return await launchAt(key, target, projectId)
      } finally {
        inFlight.delete(key)
      }
    },
    clear: async (key) => {
      await store.update((latest) => ({ ...latest, dispatches: latest.dispatches.filter((dispatch) => dispatch.key !== key) }))
      await refresh()
    }
  }
}
