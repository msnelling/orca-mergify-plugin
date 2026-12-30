import type { OrcaWorkerApi } from 'orca/worker'
import { EMPTY_TRACKING, type TrackedPullRequest, type TrackingState, type TrackingStore } from '../../application/ports.ts'
import type { FixDispatch, FixTarget } from '../../domain/fix-dispatch.ts'
import type { ChecksProgress, PullRequestRef, PullRequestState, QueueEntry, QueueStanding, RepositoryRef } from '../../domain/queue.ts'
import type { TestVerdict } from '../../domain/test-health.ts'
import { arrayOf, byKind, isBoolean, isHealth, isImpact, isNumber, isString, literal, nullable, oneOf, recordOf, shape } from '../guards.ts'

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
    held = isTrackingState(stored) ? stored : EMPTY_TRACKING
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

const isRepository = shape<RepositoryRef>({ owner: isString, name: isString })
const isPullRequestRef = shape<PullRequestRef>({ repository: isRepository, number: isNumber })

const isEntry = shape<QueueEntry>({
  number: isNumber,
  position: isNumber,
  ahead: nullable(isNumber),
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

const isTrackedPullRequest = shape<TrackedPullRequest>({
  ref: isPullRequestRef,
  workspaceId: isString,
  projectId: nullable(isString),
  branch: isString,
  url: isString,
  state: oneOf<PullRequestState>({ open: true, draft: true, merged: true, closed: true }),
  standing: isStanding,
  failedTests: nullable(arrayOf(isVerdict))
})

type Target<K extends FixTarget['kind']> = Extract<FixTarget, { kind: K }>
const isTarget = byKind<FixTarget>({
  test: shape<Target<'test'>>({ kind: literal('test'), repository: isRepository, testName: isString, testId: nullable(isString) }),
  check: shape<Target<'check'>>({ kind: literal('check'), pullRequest: isPullRequestRef, checkName: isString })
})

const isDispatch = shape<FixDispatch>({
  key: isString,
  target: isTarget,
  workspaceId: isString,
  branch: nullable(isString),
  agentStarted: isBoolean,
  workspaceSeen: isBoolean
})

const isTrackingState = shape<TrackingState>({
  pullRequests: recordOf(isTrackedPullRequest),
  lastSeenAt: recordOf(isNumber),
  dispatches: arrayOf(isDispatch)
})
