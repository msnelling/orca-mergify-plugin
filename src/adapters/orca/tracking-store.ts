import type { OrcaWorkerApi } from 'orca/worker'
import { EMPTY_TRACKING, type PullRequestFacts, type TrackedPullRequest, type TrackingState, type TrackingStore } from '../../application/ports.ts'
import type { FixDispatch, FixPullRequest, FixTarget, FixWorkspace } from '../../domain/fix-dispatch.ts'
import type { ChecksProgress, ChecksTally, PullRequestRef, PullRequestState, QueueEntry, QueueReadiness, QueueStanding, RepositoryRef } from '../../domain/queue.ts'
import type { TestVerdict } from '../../domain/test-health.ts'
import { arrayOf, byKind, isBoolean, isHealth, isImpact, isNumber, isString, literal, nullable, oneOf, optional, recordOf, shape } from '../guards.ts'

const STORAGE_KEY = 'tracking'

/**
 * The state is read from storage once and then held here, so this must be the only writer of its
 * key. A failed write keeps the new state in memory.
 *
 * The key is never written before it has been read: what it holds would be lost. While it cannot be
 * read, `load` and `update` reject, and the next call reads again.
 */
export function createTrackingStore(orca: OrcaWorkerApi): TrackingStore {
  let held: TrackingState | undefined
  let tail: Promise<unknown> = Promise.resolve()

  // Reads and writes take turns, so a slow read never puts an older state back.
  function inTurn<T>(task: () => Promise<T>): Promise<T> {
    const run = tail.then(task)
    tail = run.catch(() => {})
    return run
  }

  async function current(): Promise<TrackingState> {
    if (held) return held
    let stored: unknown
    try {
      stored = await orca.storage.get(STORAGE_KEY)
    } catch {
      throw new Error('tracking state could not be read')
    }
    held = isStoredState(stored) ? toTracking(stored) : EMPTY_TRACKING
    return held
  }

  async function write(state: TrackingState): Promise<void> {
    held = state
    try {
      await orca.storage.set(STORAGE_KEY, state)
    } catch {
      // The state held in memory stays the one in use.
    }
  }

  // Callers only ever see copies.
  return {
    load: () => inTurn(async () => structuredClone(await current())),
    update: (change) =>
      inTurn(async () => {
        const latest = structuredClone(await current())
        const next = change(latest)
        if (next !== latest) await write(structuredClone(next))
        return structuredClone(next)
      })
  }
}

/** What earlier versions did not store. */
type LaterFields = PullRequestFacts & Pick<TrackedPullRequest, 'readiness'>
type StoredPullRequest = Omit<TrackedPullRequest, keyof LaterFields> & Partial<LaterFields>
/** Before fixes were followed, all that was stored of a workspace was whether it had been seen. */
type FollowedFields = Pick<FixDispatch, 'workspace' | 'at' | 'pullRequest'>
type StoredDispatch = Omit<FixDispatch, keyof FollowedFields> & Partial<FollowedFields> & { workspaceSeen?: boolean }
type StoredState = Omit<TrackingState, 'pullRequests' | 'dispatches'> & { pullRequests: Record<string, StoredPullRequest>; dispatches: StoredDispatch[] }

const UNKNOWN: LaterFields = { title: '', updatedAt: null, checks: null, base: null, readiness: null }

function toDispatch({ workspaceSeen, ...stored }: StoredDispatch): FixDispatch {
  return { workspace: workspaceSeen ? 'listed' : 'awaited', at: null, pullRequest: null, ...stored }
}

function toTracking(stored: StoredState): TrackingState {
  return { ...stored, pullRequests: Object.fromEntries(Object.entries(stored.pullRequests).map(([key, row]) => [key, { ...UNKNOWN, ...row }])), dispatches: stored.dispatches.map(toDispatch) }
}

const isPullRequestState = oneOf<PullRequestState>({ open: true, draft: true, merged: true, closed: true })
const isRepository = shape<RepositoryRef>({ owner: isString, name: isString })
const isPullRequestRef = shape<PullRequestRef>({ repository: isRepository, number: isNumber })

const isEntry = shape<QueueEntry>({
  number: isNumber,
  position: isNumber,
  checks: nullable(shape<ChecksProgress>({ passed: isNumber, total: isNumber })),
  estimatedMergeAt: nullable(isNumber)
})

type Standing<K extends QueueStanding['kind']> = Extract<QueueStanding, { kind: K }>
const isStanding = byKind<QueueStanding>({
  'not-queued': shape<Standing<'not-queued'>>({ kind: literal('not-queued') }),
  requested: shape<Standing<'requested'>>({ kind: literal('requested'), at: isNumber }),
  queued: shape<Standing<'queued'>>({ kind: literal('queued'), entry: isEntry }),
  merged: shape<Standing<'merged'>>({ kind: literal('merged') }),
  left: shape<Standing<'left'>>({
    kind: literal('left'),
    at: isNumber,
    checksFailed: isBoolean,
    reason: nullable(isString),
    batchId: nullable(isString),
    failedChecks: arrayOf(isString),
    seen: isBoolean
  })
})

const isVerdict = shape<TestVerdict>({
  testId: isString,
  name: isString,
  health: isHealth,
  impact: nullable(isImpact),
  quarantined: isBoolean
})

const isStoredPullRequest = shape<StoredPullRequest>({
  ref: isPullRequestRef,
  workspaceId: nullable(isString),
  projectId: nullable(isString),
  branch: isString,
  url: isString,
  state: isPullRequestState,
  standing: isStanding,
  failedTests: nullable(arrayOf(isVerdict)),
  title: optional(isString),
  updatedAt: optional(nullable(isNumber)),
  base: optional(nullable(isString)),
  readiness: optional(nullable(oneOf<QueueReadiness>({ ready: true, waiting: true }))),
  checks: optional(nullable(shape<ChecksTally>({ passed: isNumber, failed: isNumber, running: isNumber })))
})

type Target<K extends FixTarget['kind']> = Extract<FixTarget, { kind: K }>
const isTarget = byKind<FixTarget>({
  test: shape<Target<'test'>>({ kind: literal('test'), repository: isRepository, testName: isString, testId: nullable(isString) }),
  check: shape<Target<'check'>>({ kind: literal('check'), pullRequest: isPullRequestRef, checkName: isString })
})

const isDispatchShape = shape<StoredDispatch>({
  key: isString,
  target: isTarget,
  workspaceId: isString,
  branch: nullable(isString),
  agentStarted: isBoolean,
  workspaceSeen: optional(isBoolean),
  workspace: optional(oneOf<FixWorkspace>({ awaited: true, listed: true, gone: true })),
  at: optional(nullable(isNumber)),
  pullRequest: optional(
    nullable(shape<FixPullRequest>({ number: isNumber, state: isPullRequestState, mergedAt: nullable(isNumber) }))
  )
})
/** Either version says what is known of the workspace. */
const isStoredDispatch = (value: unknown): value is StoredDispatch => isDispatchShape(value) && (value.workspace !== undefined || value.workspaceSeen !== undefined)

const isStoredState = shape<StoredState>({
  pullRequests: recordOf(isStoredPullRequest),
  lastSeenAt: recordOf(isNumber),
  dispatches: arrayOf(isStoredDispatch)
})
