export type RepositoryRef = { owner: string; name: string }
export type PullRequestRef = { repository: RepositoryRef; number: number }
export type PullRequestState = 'open' | 'draft' | 'merged' | 'closed'
export type ChecksProgress = { passed: number; total: number }
/** What has become of the checks GitHub has for a pull request; skipped and neutral ones count as passed. */
export type ChecksTally = { passed: number; failed: number; running: number }
export type QueueEntry = { number: number; position: number; checks: ChecksProgress | null; estimatedMergeAt: number | null }
/** A place in the queue, whoever's pull request it is. */
export type QueuePlace = { entry: QueueEntry; title: string; url: string; author: string }
/** What a batch is doing, or waits for; 'unknown' for what Mergify may add. A batch that failed is split to find the pull request at fault. */
export type BatchStage =
  | 'preparing' | 'testing' | 'splitting' | 'passed' | 'failed' | 'merged' | 'behind' | 'needs-later' | 'retesting' | 'scheduled' | 'needs-slot' | 'frozen' | 'unknown'
/** `pullRequests` are their numbers. The `parts` are what a batch was split into, each tested by itself. */
export type QueueBatch = { stage: BatchStage; checks: ChecksProgress & { failed: number }; pullRequests: number[]; parts: QueueBatch[] }
/** A batch that still takes in pull requests: it starts with `target` of them, or at `startsBy` with those it has. */
export type FormingBatch = { pullRequests: number[]; target: number; startsBy: number | null }
export type QueuePause = { reason: string | null }
/** A pull request that the queue has merged. */
export type QueueMerge = { number: number; title: string; url: string; author: string; at: number }
export type DepartureEvent = { number: number; at: number; merged: boolean; checksFailed: boolean; reason: string; batchId: string | null; failedChecks: string[] }
/** By pull request number, the latest departure of each. */
export type Departures = Map<number, DepartureEvent>
export type QueueStanding =
  | { kind: 'not-queued' }
  | { kind: 'requested'; at: number }
  | { kind: 'queued'; entry: QueueEntry }
  | { kind: 'merged' }
  | { kind: 'left'; at: number; checksFailed: boolean; reason: string | null; batchId: string | null; failedChecks: string[]; seen: boolean }
/** A standing that has to do with the queue: on its way in, in it, or on show after leaving it. */
export type QueueStay = Exclude<QueueStanding, { kind: 'not-queued' | 'merged' }>
/** Where an open pull request is on its way through the queue. */
export type PullRequestPhase = QueueStay['kind'] | 'open' | 'draft'
/** Whether a pull request nobody has queued meets the conditions of the queue. */
export type QueueReadiness = 'ready' | 'waiting'
/** What says that Mergify holds no request for a pull request: its list of unqueued ones, which can lag behind, or its refusal to take the request back, which cannot. */
export type UnqueuedEvidence = 'listing' | 'refusal'
export type QueueObservation = { entry: QueueEntry | null; departure: DepartureEvent | null; state: PullRequestState; unqueuedEvidence: UnqueuedEvidence | null; now: number }
/** How a pull request stands with the queue. `readiness` is null when it is in the queue or asked for, and when Mergify does not say. */
export type QueueRow = { state: PullRequestState; standing: QueueStanding; readiness: QueueReadiness | null }
export type QueueTransition = { key: string; kind: 'merged' | 'cancelled' } | { key: string; kind: 'left'; reason: string | null }

/** How long Mergify's list of unqueued pull requests may take to catch up with a request. One that outlasts this waits for the conditions of the queue, which can take any time. */
const QUEUE_REQUEST_GRACE_MS = 300_000

export function repositoryKey(r: RepositoryRef): string {
  return `${r.owner}/${r.name}`
}

export function parseRepositoryKey(key: string): RepositoryRef | null {
  const [owner, name, ...rest] = key.split('/')
  return owner && name && rest.length === 0 ? { owner, name } : null
}

export function pullRequestKey(p: PullRequestRef): string {
  return `${repositoryKey(p.repository)}#${p.number}`
}

/** Strict, as what it answers becomes an address. */
export function parsePullRequestKey(key: string): PullRequestRef | null {
  const [, owner, name, number] = /^([\w.-]+)\/([\w.-]+)#([1-9]\d*)$/.exec(key) ?? []
  return owner && name && number ? { repository: { owner, name }, number: Number(number) } : null
}

/** Where it is on GitHub. */
export function pullRequestUrl({ repository, number }: PullRequestRef): string {
  return `https://github.com/${repositoryKey(repository)}/pull/${number}`
}

/** Whether only the queue can tell what becomes of the pull request. */
export function awaitsDeparture({ kind }: QueueStanding): boolean {
  return kind === 'queued' || kind === 'requested'
}

function isRecent({ at }: { at: number }, now: number): boolean {
  return now - at < QUEUE_REQUEST_GRACE_MS
}

/** Whether news is to be expected soon. A request that is no longer recent waits for conditions, maybe for days. */
export function isMoving(standing: QueueStanding, now: number): boolean {
  return standing.kind === 'queued' || (standing.kind === 'requested' && isRecent(standing, now))
}

export function hasStay(standing: QueueStanding): standing is QueueStay {
  return awaitsDeparture(standing) || standing.kind === 'left'
}

export function latestByNumber(events: readonly DepartureEvent[]): Departures {
  return new Map([...events].sort((a, b) => a.at - b.at).map((event) => [event.number, event]))
}

export function nextStanding(previous: QueueStanding, seen: QueueObservation): QueueStanding {
  const { entry, departure, state, unqueuedEvidence, now } = seen
  if (entry) return { kind: 'queued', entry }
  // A departure from before the request belongs to an earlier stay in the queue.
  if (departure && !(previous.kind === 'requested' && departure.at < previous.at)) {
    return afterDeparture(previous, departure)
  }
  if (state === 'merged') return { kind: 'merged' }
  const closed = state === 'closed'
  switch (previous.kind) {
    case 'left':
      return closed ? { kind: 'not-queued' } : previous
    case 'requested':
      if (closed || unqueuedEvidence === 'refusal') return { kind: 'not-queued' }
      return unqueuedEvidence === 'listing' && !isRecent(previous, now) ? { kind: 'not-queued' } : previous
    case 'queued':
      return closed ? { kind: 'not-queued' } : { kind: 'left', at: now, checksFailed: false, reason: null, batchId: null, failedChecks: [], seen: false }
    case 'merged':
    case 'not-queued':
      return previous
  }
}

/** Whether Mergify knows it as an open pull request that nobody has asked to queue. */
function isOpenUnqueued({ state, standing, readiness }: QueueRow): boolean {
  return standing.kind === 'not-queued' && readiness !== null && phaseOf(state, standing) !== null
}

export function diffQueue(previous: Record<string, QueueRow>, next: Record<string, QueueRow>): QueueTransition[] {
  return Object.entries(next).flatMap(([key, row]): QueueTransition[] => {
    const { standing } = row
    const before = previous[key]?.standing
    // Only a pull request that had a stay in the queue can be reported as merged out of it.
    if (standing.kind === 'merged') {
      return before && hasStay(before) ? [{ key, kind: 'merged' }] : []
    }
    if (standing.kind === 'left' && !(before?.kind === 'left' && before.at === standing.at)) {
      return [{ key, kind: 'left', reason: standing.reason }]
    }
    if (before?.kind === 'requested' && isOpenUnqueued(row)) return [{ key, kind: 'cancelled' }]
    return []
  })
}

/** Null once the pull request has merged or was closed. */
export function phaseOf(state: PullRequestState, standing: QueueStanding): PullRequestPhase | null {
  if (hasStay(standing)) return standing.kind
  if (standing.kind === 'merged') return null
  if (state === 'open') return 'open'
  return state === 'draft' ? 'draft' : null
}

function afterDeparture(previous: QueueStanding, departure: DepartureEvent): QueueStanding {
  if (departure.merged) return { kind: 'merged' }
  if (previous.kind === 'left' && previous.at === departure.at) return previous
  const { at, checksFailed, reason, batchId, failedChecks } = departure
  return { kind: 'left', at, checksFailed, reason, batchId, failedChecks, seen: false }
}
