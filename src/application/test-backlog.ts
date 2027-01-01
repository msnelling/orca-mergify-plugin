import { type FixDispatch, fixStage, fixTargetKey, hasEnded, hasMerged, isUnderWay } from '../domain/fix-dispatch.ts'
import { type RepositoryRef, repositoryKey } from '../domain/queue.ts'
import type { TestFacts } from '../domain/test-facts.ts'
import { isHealthyTest, quarantineReason, type TestAvailability } from '../domain/test-health.ts'
import { appliesOn, mayLift, type TrackedTest, trackedTests } from '../domain/tracked-test.ts'
import { ok, type Refusal, type RefusalCode, type Result, refuse, type TestHealth, type TrackingStore } from './ports.ts'

export type BacklogView = {
  repository: RepositoryRef
  /** Why there is nothing to list, when Mergify says so. */
  availability: TestAvailability
  tests: TrackedTest[]
  /** Which lists hold only the first of what there is; null for the dormant ones when they could not be read. */
  truncated: { unhealthy: boolean; dormant: boolean | null; quarantined: boolean }
  healthy: number | null
  /** Why the quarantines are not known. */
  quarantineProblem: Refusal | null
  /** By test id, those that have been asked for. */
  facts: ReadonlyMap<string, TestFacts | 'unreadable'>
  problem: Refusal | null
}
export type TestBacklog = {
  /** Loads the repository's backlog; nothing polls it afterwards. */
  select(repository: RepositoryRef): Promise<void>
  current(): BacklogView | null
  quarantine(repository: RepositoryRef, testName: string): Promise<Result<void>>
  /** Lifts every quarantine of the test that applies on the default branch. */
  lift(repository: RepositoryRef, testId: string): Promise<Result<void>>
  readFacts(repository: RepositoryRef, testId: string): Promise<void>
  reset(): void
}

/** The refusals that say Mergify has nothing to list here, as opposed to a failure to list it. */
type EmptyState = Exclude<TestAvailability, 'available'>
const EMPTY_STATES: ReadonlySet<RefusalCode> = new Set<EmptyState>(['quarantine-not-in-plan', 'test-engine-not-set-up', 'branch-not-tracked'])

export function isEmptyState(code: RefusalCode): code is EmptyState {
  return EMPTY_STATES.has(code)
}

/** `defaultBranch` answers an empty name when it is not known. */
export function createTestBacklog(deps: {
  testHealth: TestHealth
  store: TrackingStore
  defaultBranch: (repository: RepositoryRef) => string
  refresh: (repository: RepositoryRef) => Promise<void>
}): TestBacklog {
  const { testHealth, store, defaultBranch, refresh } = deps
  let view: BacklogView | null = null
  /** Counts the loads and resets, so that only the answer to the latest one is kept. */
  let turn = 0
  /** The repository last asked for, which the view lags while it loads, and its default branch: that is known only while it is in focus. */
  let selected: { repository: RepositoryRef; branch: string } | null = null
  /** Replaced to forget them, so that an answer still under way goes to the discarded ones. */
  let facts = new Map<string, TestFacts | 'unreadable'>()

  async function read(repository: RepositoryRef, branch: string): Promise<BacklogView> {
    const [unhealthy, dormant, quarantines, healthy] = await Promise.all([
      testHealth.tests(repository, { healths: ['flaky', 'broken'] }),
      testHealth.tests(repository, { healths: ['dormant'] }),
      testHealth.quarantines(repository),
      testHealth.healthyCount(repository)
    ])
    const found: BacklogView = {
      repository,
      availability: 'available',
      tests: [],
      truncated: { unhealthy: unhealthy.ok && unhealthy.value.truncated, dormant: dormant.ok ? dormant.value.truncated : null, quarantined: quarantines.ok && quarantines.value.truncated },
      healthy: healthy.ok ? healthy.value : null,
      quarantineProblem: quarantines.ok ? null : quarantines.refusal,
      facts,
      problem: null
    }
    if (!unhealthy.ok) {
      const { code } = unhealthy.refusal
      return isEmptyState(code) ? { ...found, availability: code } : { ...found, problem: unhealthy.refusal }
    }
    const readings = [...unhealthy.value.readings, ...(dormant.ok ? dormant.value.readings : [])]
    const applying = quarantines.ok ? quarantines.value.quarantines.filter((quarantine) => appliesOn(quarantine, branch)) : []
    return { ...found, tests: trackedTests(readings, applying) }
  }

  /** Answers whether the answer was still wanted when it came. */
  async function load({ repository, branch }: NonNullable<typeof selected>): Promise<boolean> {
    const own = ++turn
    const loaded = await read(repository, branch)
    if (own !== turn) return false
    view = loaded
    return true
  }

  /** The listed tests whose fix merged: when they last failed tells whether it has held. */
  async function testsWithMergedFix(repository: RepositoryRef): Promise<string[]> {
    const mended = new Set((await dispatchesAt(repository)).flatMap(({ dispatch, testName }) => (hasMerged(dispatch) ? [testName] : [])))
    return (view?.tests ?? []).flatMap(({ name, testId }) => (mended.has(name) ? [testId] : []))
  }

  /** Those that were asked for before, and those of tests whose fix merged; of a test that is no longer listed they are forgotten. */
  async function readFactsAgain(repository: RepositoryRef): Promise<void> {
    const listed = new Set(view?.tests.map(({ testId }) => testId))
    for (const testId of facts.keys()) if (!listed.has(testId)) facts.delete(testId)
    const wanted = new Set([...facts.keys(), ...(await testsWithMergedFix(repository))])
    await Promise.all([...wanted].map((testId) => readFacts(repository, testId)))
  }

  async function readFacts(repository: RepositoryRef, testId: string): Promise<void> {
    if (!isSelected(repository)) return
    const into = facts
    const answer = await testHealth.facts(repository, testId)
    if (answer.ok) into.set(testId, answer.value)
    else if (!into.has(testId)) into.set(testId, 'unreadable')
  }

  /** Reads back what became of a change, whatever the answer to it was. */
  async function readBack(repository: RepositoryRef): Promise<void> {
    if (selected && isSelected(repository)) {
      await load(selected)
      await endHealthyDispatches(repository)
    }
    await refresh(repository)
  }

  function isSelected(repository: RepositoryRef): boolean {
    return selected !== null && repositoryKey(selected.repository) === repositoryKey(repository)
  }

  /** The attempts at tests of this repository, each with the name of its test. */
  async function dispatchesAt(repository: RepositoryRef): Promise<{ dispatch: FixDispatch; testName: string }[]> {
    return (await store.load()).dispatches.flatMap((dispatch) => {
      const { target } = dispatch
      return target.kind === 'test' && repositoryKey(target.repository) === repositoryKey(repository) ? [{ dispatch, testName: target.testName }] : []
    })
  }

  /** Ends the dispatches at tests of this repository that are healthy again. Answers whether any did. */
  async function endHealthyDispatches(repository: RepositoryRef): Promise<boolean> {
    const own = await dispatchesAt(repository)
    if (own.length === 0) return false
    const verdicts = await testHealth.verdicts(repository, own.map(({ testName }) => testName))
    if (!verdicts.ok) return false
    const ended = new Set(own.filter(({ dispatch, testName }) => hasEnded(dispatch, { testHealthy: isHealthyTest(testName, verdicts.value) })).map(({ dispatch }) => dispatch.key))
    if (ended.size === 0) return false
    await store.update((latest) => ({ ...latest, dispatches: latest.dispatches.filter(({ key }) => !ended.has(key)) }))
    return true
  }

  /** The branch on which a fix for the test is still to come. */
  async function fixBranchOf(repository: RepositoryRef, testName: string): Promise<string | null> {
    const key = fixTargetKey({ kind: 'test', repository, testName, testId: null })
    const dispatch = (await store.load()).dispatches.find((one) => one.key === key)
    return dispatch && isUnderWay(fixStage(dispatch, null)) ? dispatch.branch : null
  }

  return {
    select: async (repository) => {
      const held = isSelected(repository) ? selected : null
      if (!held) facts = new Map()
      selected = { repository, branch: defaultBranch(repository) || (held?.branch ?? '') }
      if (await load(selected)) await readFactsAgain(repository)
      // What is on show still has the ended dispatches until a refresh.
      if (await endHealthyDispatches(repository)) await refresh(repository)
    },
    current: () => view,
    quarantine: async (repository, testName) => {
      const result = await testHealth.quarantine(repository, testName, quarantineReason(await fixBranchOf(repository, testName)))
      await readBack(repository)
      return result
    },
    lift: async (repository, testId) => {
      const test = view !== null && repositoryKey(view.repository) === repositoryKey(repository) ? view.tests.find((one) => one.testId === testId) : undefined
      if (!test || !mayLift(test)) return refuse('not-quarantined')
      const results: Result<void>[] = []
      for (const { id } of test.quarantines) results.push(await testHealth.lift(repository, id))
      await readBack(repository)
      return results.find((result) => !result.ok) ?? ok(undefined)
    },
    readFacts,
    reset: () => {
      turn += 1
      selected = null
      view = null
      facts = new Map()
    }
  }
}
