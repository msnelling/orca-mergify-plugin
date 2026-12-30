import type { OrcaWorkerApi } from 'orca/worker'
import { EMPTY_TRACKING, type TrackedPullRequest, type TrackingState, type TrackingStore } from '../../application/ports.ts'
import type { FixDispatch, FixTarget } from '../../domain/fix-dispatch.ts'
import type { ChecksProgress, PullRequestRef, PullRequestState, QueueEntry, QueueStanding, RepositoryRef } from '../../domain/queue.ts'
import type { Health, Impact, TestVerdict } from '../../domain/test-health.ts'

const STORAGE_KEY = 'tracking'

type Change = Parameters<TrackingStore['update']>[0]

/**
 * The state is read from storage once and then held here, so this must be the only writer of its
 * key. A failed write keeps the new state in memory.
 *
 * The key is never written before it has been read: what it holds would be lost. Until then, changes
 * apply in memory to the empty state, and run again, in order, on the stored one once a read succeeds.
 */
export function createTrackingStore(orca: OrcaWorkerApi): TrackingStore {
  let held: TrackingState | undefined
  let unread: { state: TrackingState; changes: Change[] } = { state: EMPTY_TRACKING, changes: [] }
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
      // Not held: the next call reads again.
      return unread.state
    }
    const read = isTrackingState(stored) ? stored : EMPTY_TRACKING
    const { changes } = unread
    if (changes.length === 0) {
      held = read
      return read
    }
    const state = changes.reduce((latest, change) => change(latest), structuredClone(read))
    await write(state)
    return state
  }

  /** Keeps a change made before the key could be read. */
  function defer(change: Change, state: TrackingState): void {
    unread = { state, changes: [...unread.changes, change] }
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
        if (next !== latest) {
          if (held) await write(structuredClone(next))
          else defer(change, structuredClone(next))
        }
        return structuredClone(next)
      })
  }
}

type Guard<T> = (value: unknown) => value is T

const isString = (value: unknown): value is string => typeof value === 'string'
const isNumber = (value: unknown): value is number => typeof value === 'number'
const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean'
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

function nullable<T>(guard: Guard<T>): Guard<T | null> {
  return (value): value is T | null => value === null || guard(value)
}

function arrayOf<T>(guard: Guard<T>): Guard<T[]> {
  return (value): value is T[] => Array.isArray(value) && value.every(guard)
}

function recordOf<T>(guard: Guard<T>): Guard<Record<string, T>> {
  return (value): value is Record<string, T> => isObject(value) && Object.values(value).every(guard)
}

/** The mapped type makes the compiler ask for a guard on every field of `T`. */
function shape<T>(fields: { [K in keyof T]-?: Guard<T[K]> }): Guard<T> {
  return (value): value is T => isObject(value) && Object.entries<Guard<unknown>>(fields).every(([name, guard]) => guard(value[name]))
}

/** As `shape`, for a union told apart by `kind`: one set of fields per member. */
function byKind<T extends { kind: string }>(members: { [K in T['kind']]: Guard<Extract<T, { kind: K }>> }): Guard<T> {
  return (value): value is T =>
    isObject(value) && isString(value.kind) && Object.hasOwn(members, value.kind) && (members as Record<string, Guard<T>>)[value.kind]?.(value) === true
}

/** The record type makes the compiler ask for every member of the union. */
function oneOf<T extends string>(members: Record<T, true>): Guard<T> {
  return (value): value is T => isString(value) && Object.hasOwn(members, value)
}

function literal<T extends string>(expected: T): Guard<T> {
  return (value): value is T => value === expected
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
    code: nullable(isString),
    reason: nullable(isString),
    batchId: nullable(isString),
    failedChecks: arrayOf(isString),
    seen: isBoolean
  })
})

const isVerdict = shape<TestVerdict>({
  testId: isString,
  name: isString,
  health: oneOf<Health>({ healthy: true, flaky: true, broken: true, dormant: true }),
  impact: nullable(oneOf<Impact>({ low: true, medium: true, high: true })),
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
  failedTests: arrayOf(isVerdict)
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
  startedAt: isNumber,
  agentStarted: isBoolean
})

const isTrackingState = shape<TrackingState>({
  pullRequests: recordOf(isTrackedPullRequest),
  lastSeenAt: recordOf(isNumber),
  dispatches: arrayOf(isDispatch)
})
