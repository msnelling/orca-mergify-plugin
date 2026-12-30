import { type FixDispatch, fixTargetKey, hasEnded } from '../domain/fix-dispatch.ts'
import { type RepositoryRef, repositoryKey } from '../domain/queue.ts'
import { type Health, quarantineReason, type TestAvailability, type TestVerdict } from '../domain/test-health.ts'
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
const EMPTY_STATES: Partial<Record<RefusalCode, TestAvailability>> = {
  'quarantine-not-in-plan': 'quarantine-not-in-plan',
  'test-engine-not-set-up': 'not-set-up',
  'branch-not-tracked': 'branch-not-tracked'
}

function viewOf(repository: RepositoryRef, result: Result<{ tests: TestVerdict[]; truncated: boolean }>): BacklogView {
  if (result.ok) return { repository, availability: 'available', ...result.value, problem: null }
  const emptyState = EMPTY_STATES[result.refusal.code]
  return { repository, availability: emptyState ?? 'available', tests: [], truncated: false, problem: emptyState ? null : result.refusal }
}

/** Healthy only if every verdict under the name is: one name can be several tests, one per job. */
function healthOf(testName: string, verdicts: TestVerdict[]): Health | null {
  const named = verdicts.filter((verdict) => verdict.name === testName)
  return named.length > 0 && named.every((verdict) => verdict.health === 'healthy') ? 'healthy' : null
}

export function createTestBacklog(deps: { testHealth: TestHealth; store: TrackingStore; refresh: (repository: RepositoryRef) => Promise<void> }): TestBacklog {
  const { testHealth, store, refresh } = deps
  let view: BacklogView | null = null
  /** Counts the loads and resets, so that only the answer to the latest one is kept. */
  let turn = 0
  /** Counts the resets: what an answer says about the plan holds only for the account that asked. */
  let resets = 0
  /** The repository last asked for, which the view lags while it loads. */
  let selected: RepositoryRef | null = null
  /** By repository key. Remembered, so that Mergify is not asked again for what the plan does not include. */
  const notInPlan = new Set<string>()

  function rememberPlan(repository: RepositoryRef, result: Result<unknown>, askedAfter: number): void {
    if (askedAfter === resets && !result.ok && result.refusal.code === 'quarantine-not-in-plan') notInPlan.add(repositoryKey(repository))
  }

  async function load(repository: RepositoryRef): Promise<void> {
    const own = ++turn
    const askedAfter = resets
    const result = notInPlan.has(repositoryKey(repository)) ? refuse('quarantine-not-in-plan') : await testHealth.backlog(repository)
    rememberPlan(repository, result, askedAfter)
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
    const ended = new Set(
      own
        .filter(({ dispatch, testName }) => hasEnded(dispatch, { workspaceExists: true, health: healthOf(testName, verdicts.value) }))
        .map(({ dispatch }) => dispatch.key)
    )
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
      const askedAfter = resets
      const result = await testHealth.quarantine(repository, testName, quarantineReason(branch))
      rememberPlan(repository, result, askedAfter)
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
      resets += 1
      selected = null
      view = null
      notInPlan.clear()
    }
  }
}
