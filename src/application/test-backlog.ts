import { type FixDispatch, fixTargetKey, hasEnded } from '../domain/fix-dispatch.ts'
import { type RepositoryRef, repositoryKey } from '../domain/queue.ts'
import { isHealthyTest, quarantineReason, type TestAvailability, type TestVerdict } from '../domain/test-health.ts'
import { type Refusal, type RefusalCode, type Result, refuse, type TestHealth, type TrackingStore } from './ports.ts'

export type BacklogView = { repository: RepositoryRef; availability: TestAvailability; tests: TestVerdict[]; truncated: boolean; problem: Refusal | null }
export type TestBacklog = {
  /** Loads the repository's backlog; nothing polls it afterwards. */
  select(repository: RepositoryRef): Promise<void>
  current(): BacklogView | null
  quarantine(repository: RepositoryRef, testName: string): Promise<Result<void>>
  reset(): void
}

/** The refusals that say Mergify has nothing to list here, as opposed to a failure to list it. */
type EmptyState = Exclude<TestAvailability, 'available'>
const EMPTY_STATES: ReadonlySet<RefusalCode> = new Set<EmptyState>(['quarantine-not-in-plan', 'test-engine-not-set-up', 'branch-not-tracked'])

export function isEmptyState(code: RefusalCode): code is EmptyState {
  return EMPTY_STATES.has(code)
}

function viewOf(repository: RepositoryRef, result: Result<{ tests: TestVerdict[]; truncated: boolean }>): BacklogView {
  if (result.ok) return { repository, availability: 'available', ...result.value, problem: null }
  const nothing = { repository, tests: [], truncated: false }
  const { code } = result.refusal
  return isEmptyState(code) ? { ...nothing, availability: code, problem: null } : { ...nothing, availability: 'available', problem: result.refusal }
}

export function createTestBacklog(deps: { testHealth: TestHealth; store: TrackingStore; refresh: (repository: RepositoryRef) => Promise<void> }): TestBacklog {
  const { testHealth, store, refresh } = deps
  let view: BacklogView | null = null
  /** Counts the loads and resets, so that only the answer to the latest one is kept. */
  let turn = 0
  /** The repository last asked for, which the view lags while it loads. */
  let selected: RepositoryRef | null = null
  /**
   * By repository key. Remembered, so that Mergify is not asked again for what the plan does not include.
   * A reset replaces the set, so an answer still under way marks the discarded one: it holds only for the account that asked.
   */
  let notInPlan = new Set<string>()

  function rememberPlan(marked: Set<string>, repository: RepositoryRef, result: Result<unknown>): void {
    if (!result.ok && result.refusal.code === 'quarantine-not-in-plan') marked.add(repositoryKey(repository))
  }

  async function load(repository: RepositoryRef): Promise<void> {
    const own = ++turn
    const marked = notInPlan
    const result = marked.has(repositoryKey(repository)) ? refuse('quarantine-not-in-plan') : await testHealth.backlog(repository)
    rememberPlan(marked, repository, result)
    if (own === turn) view = viewOf(repository, result)
  }

  function isSelected(repository: RepositoryRef): boolean {
    return selected !== null && repositoryKey(selected) === repositoryKey(repository)
  }

  /** Ends the dispatches at tests of this repository that are healthy again. Answers whether any did. */
  async function endHealthyDispatches(repository: RepositoryRef): Promise<boolean> {
    const own = (await store.load()).dispatches.flatMap((dispatch) => {
      const { target } = dispatch
      return target.kind === 'test' && repositoryKey(target.repository) === repositoryKey(repository) ? [{ dispatch, testName: target.testName }] : []
    })
    if (own.length === 0) return false
    const verdicts = await testHealth.verdicts(repository, own.map(({ testName }) => testName))
    if (!verdicts.ok) return false
    const ended = new Set(own.filter(({ dispatch, testName }) => hasEnded(dispatch, { testHealthy: isHealthyTest(testName, verdicts.value) })).map(({ dispatch }) => dispatch.key))
    if (ended.size === 0) return false
    await store.update((latest) => ({ ...latest, dispatches: latest.dispatches.filter(({ key }) => !ended.has(key)) }))
    return true
  }

  async function dispatchAt(repository: RepositoryRef, testName: string): Promise<FixDispatch | undefined> {
    const key = fixTargetKey({ kind: 'test', repository, testName, testId: null })
    return (await store.load()).dispatches.find((dispatch) => dispatch.key === key)
  }

  return {
    select: async (repository) => {
      selected = repository
      await load(repository)
      // What is on show still has the ended dispatches until a refresh.
      if (await endHealthyDispatches(repository)) await refresh(repository)
    },
    current: () => view,
    quarantine: async (repository, testName) => {
      const branch = (await dispatchAt(repository, testName))?.branch ?? null
      const marked = notInPlan
      const result = await testHealth.quarantine(repository, testName, quarantineReason(branch))
      rememberPlan(marked, repository, result)
      // Read back what became of it, whatever the answer.
      if (isSelected(repository)) {
        await load(repository)
        await endHealthyDispatches(repository)
      }
      await refresh(repository)
      return result
    },
    reset: () => {
      turn += 1
      selected = null
      view = null
      notInPlan = new Set()
    }
  }
}
