import { composeBrief, type TestEvidence } from '../domain/fix-brief.ts'
import { canDispatch, type FixDispatch, type FixTarget, fixTargetKey, fixWorkspaceName } from '../domain/fix-dispatch.ts'
import { type RepositoryRef, repositoryKey } from '../domain/queue.ts'
import type { TestFacts } from '../domain/test-facts.ts'
import { trackedTests } from '../domain/tracked-test.ts'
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

const NO_FACTS: TestFacts = { profile: null, changes: [], failures: [] }

export function createFixDispatcher(deps: {
  testHealth: TestHealth
  launcher: FixAgentLauncher
  workspaces: Workspaces
  locator: PullRequestLocator
  store: TrackingStore
  agent: () => Promise<string>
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

  /** What Mergify knows about a test; the brief does without whatever it will not say. Null when that is nothing. */
  async function evidenceFor({ repository, testName, testId }: Extract<FixTarget, { kind: 'test' }>): Promise<TestEvidence | null> {
    const listed = await testHealth.tests(repository, { name: testName })
    const tests = listed.ok ? trackedTests(listed.value.readings, []) : []
    const known = tests.find((test) => test.testId === testId) ?? tests[0]
    const id = testId ?? known?.testId
    const facts = id === undefined ? null : await testHealth.facts(repository, id)
    if (!known && !facts?.ok) return null
    return { health: known?.health ?? null, impact: known?.impact ?? null, since: known?.since ?? null, places: known?.places ?? [], facts: facts?.ok ? facts.value : NO_FACTS }
  }

  async function launchAt(key: string, target: FixTarget, projectId: string | null): Promise<Result<FixDispatch>> {
    const found = await findProject(target.kind === 'test' ? target.repository : target.pullRequest.repository, projectId)
    if (!found.ok) return found
    const { project, defaultBranch } = found.value
    if (defaultBranch === '') return refuse('no-default-branch')
    const brief = composeBrief({ target, defaultBranch, test: target.kind === 'test' ? await evidenceFor(target) : null })
    const launched = await launcher.launch({ projectId: project.id, name: fixWorkspaceName(target), baseBranch: defaultBranch, agent: await deps.agent(), brief })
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
