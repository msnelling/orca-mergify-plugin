import { composeBrief, type TestEvidence } from '../domain/fix-brief.ts'
import { canDispatch, type FixDispatch, type FixTarget, fixTargetKey, fixWorkspaceName, hasMerged, targetRepository } from '../domain/fix-dispatch.ts'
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
type Target<Kind extends FixTarget['kind']> = Extract<FixTarget, { kind: Kind }>
/** A target with what Mergify knows of it, which is nothing of a check: asked for once, however often it is wanted. */
type Subject = { target: Target<'check'> } | { target: Target<'test'>; evidence: () => Promise<TestEvidence> }

const NO_FACTS: TestFacts = { profile: null, changes: [], failures: [] }
const UNKNOWN: Omit<TestEvidence, 'facts'> = { health: null, impact: null, since: null, places: [] }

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

  /** What Mergify knows about a test; the brief does without whatever it will not say. */
  async function evidenceFor({ repository, testName, testId }: Target<'test'>): Promise<TestEvidence> {
    const factsOf = async (id: string | undefined) => (id === undefined ? null : testHealth.facts(repository, id))
    // Without an id, the one with that name tells which test it is.
    const early = testId === null ? null : factsOf(testId)
    const listed = await testHealth.tests(repository, { name: testName })
    const tests = listed.ok ? trackedTests(listed.value.readings, []) : []
    const known = tests.find((test) => test.testId === testId) ?? tests[0]
    const facts = await (early ?? factsOf(known?.testId))
    const { health, impact, since, places } = known ?? UNKNOWN
    return { health, impact, since, places, facts: facts?.ok ? facts.value : NO_FACTS }
  }

  function subjectOf(target: FixTarget): Subject {
    if (target.kind === 'check') return { target }
    let asked: Promise<TestEvidence> | undefined
    return {
      target,
      evidence: () => {
        asked ??= evidenceFor(target)
        return asked
      }
    }
  }

  /** Only a fix that merged is judged by when its target last failed, so only then is Mergify asked. */
  async function lastFailureAfter(previous: FixDispatch | undefined, subject: Subject): Promise<number | null> {
    if (!('evidence' in subject) || !previous || !hasMerged(previous)) return null
    return (await subject.evidence()).facts.profile?.lastFailureAt ?? null
  }

  async function launchAt(key: string, subject: Subject, projectId: string | null): Promise<Result<FixDispatch>> {
    const { target } = subject
    const found = await findProject(targetRepository(target), projectId)
    if (!found.ok) return found
    const { project, defaultBranch } = found.value
    if (defaultBranch === '') return refuse('no-default-branch')
    const { agent, asDraft } = await deps.preferences()
    const delivery = { defaultBranch, asDraft }
    const brief = composeBrief('evidence' in subject ? { ...delivery, target: subject.target, test: await subject.evidence() } : { ...delivery, target: subject.target })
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
        const subject = subjectOf(target)
        const lastFailureAt = await lastFailureAfter(dispatches.find((dispatch) => dispatch.key === key), subject)
        if (!canDispatch(dispatches, target, lastFailureAt)) return refuse('duplicate-dispatch')
        return await launchAt(key, subject, projectId)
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
