import { composeBrief, type TestEvidence } from '../domain/fix-brief.ts'
import { attemptAt, canDispatch, type FixDispatch, type FixTarget, type FixTargetOf, fixTargetKey, fixWorkspaceName, hasMerged, targetRepository } from '../domain/fix-dispatch.ts'
import { type RepositoryRef, repositoryKey } from '../domain/queue.ts'
import type { TestFacts } from '../domain/test-facts.ts'
import { trackedTests } from '../domain/tracked-test.ts'
import {
  type Clock,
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
/** `facts` is null when Mergify lists no such test, and refused when it would not say. */
type Evidence = Omit<TestEvidence, 'facts'> & { facts: Result<TestFacts> | null }
const NO_FACTS: TestFacts = { profile: null, changes: [], failures: [] }
const UNKNOWN: Omit<TestEvidence, 'facts'> = { health: null, impact: null, since: null, places: [] }

/** The brief does without whatever Mergify will not say. */
function briefed({ facts, ...evidence }: Evidence): TestEvidence {
  return { ...evidence, facts: facts?.ok ? facts.value : NO_FACTS }
}

/** Null when there is no such test; a profile that could not be read refuses, as it may hide a later failure. */
function lastFailureOf({ facts }: Evidence): Result<number | null> {
  if (facts === null) return ok(null)
  if (!facts.ok) return facts
  return facts.value.profile ? ok(facts.value.profile.lastFailureAt) : refuse('unavailable')
}

export function createFixDispatcher(deps: {
  testHealth: TestHealth
  launcher: FixAgentLauncher
  workspaces: Workspaces
  locator: PullRequestLocator
  store: TrackingStore
  clock: Clock
  /** Read at each dispatch, so that it follows the settings as they are then. */
  preferences: () => Promise<{ agent: string; asDraft: boolean }>
  refresh: () => Promise<void>
}): FixDispatcher {
  const { testHealth, launcher, workspaces, locator, store, clock, refresh } = deps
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

  /** What Mergify knows about a test. */
  async function evidenceFor({ repository, testName, testId }: FixTargetOf<'test'>): Promise<Evidence> {
    const factsOf = async (id: string | undefined) => (id === undefined ? null : testHealth.facts(repository, id))
    // Without an id, the one with that name tells which test it is.
    const early = testId === null ? null : factsOf(testId)
    const listed = await testHealth.tests(repository, { name: testName })
    const tests = listed.ok ? trackedTests(listed.value.readings, []) : []
    const known = tests.find((test) => test.testId === testId) ?? tests[0]
    const facts = await (early ?? factsOf(known?.testId))
    const { health, impact, since, places } = known ?? UNKNOWN
    return { health, impact, since, places, facts: facts ?? (listed.ok ? null : listed) }
  }

  /** `known` is what Mergify knows of the test, when that was read already. */
  async function launchAt(key: string, target: FixTarget, projectId: string | null, known: Evidence | null): Promise<Result<FixDispatch>> {
    const found = await findProject(targetRepository(target), projectId)
    if (!found.ok) return found
    const { project, defaultBranch } = found.value
    if (defaultBranch === '') return refuse('no-default-branch')
    const { agent, asDraft } = await deps.preferences()
    const delivery = { defaultBranch, asDraft }
    const brief = composeBrief(target.kind === 'test' ? { ...delivery, target, test: briefed(known ?? (await evidenceFor(target))) } : { ...delivery, target })
    const launched = await launcher.launch({ projectId: project.id, name: fixWorkspaceName(target), baseBranch: defaultBranch, agent, brief })
    if (!launched.ok) return launched
    const { workspaceId, branch, agentStarted } = launched.value
    const dispatch: FixDispatch = { key, target, workspaceId, branch, agentStarted, workspace: 'awaited', at: clock.now(), pullRequest: null }
    // In place of the attempt it follows, if there was one.
    await store.update((latest) => ({ ...latest, dispatches: [...latest.dispatches.filter((earlier) => earlier.key !== key), dispatch] }))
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
        const { dispatches } = await store.load()
        const previous = attemptAt(dispatches, target)
        // Only a fix that merged is judged by when its test last failed, so only then is Mergify asked before the decision.
        const known = target.kind === 'test' && previous && hasMerged(previous) ? await evidenceFor(target) : null
        const lastFailure = known ? lastFailureOf(known) : ok(null)
        if (!lastFailure.ok) return lastFailure
        if (!canDispatch(previous, lastFailure.value)) return refuse('duplicate-dispatch')
        return await launchAt(key, target, projectId, known)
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
