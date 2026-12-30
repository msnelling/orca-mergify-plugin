export type RepositoryRef = { owner: string; name: string }
export type PullRequestRef = { repository: RepositoryRef; number: number }
export type PullRequestState = 'open' | 'draft' | 'merged' | 'closed'
export type ChecksProgress = { passed: number; total: number }
export type QueueEntry = { number: number; position: number; ahead: number | null; checks: ChecksProgress | null; estimatedMergeAt: number | null }
export type DepartureEvent = { number: number; at: number; merged: boolean; code: string; reason: string; batchId: string | null; failedChecks: string[] }
export type QueueStanding =
  | { kind: 'not-queued' }
  | { kind: 'requested'; at: number }
  | { kind: 'queued'; entry: QueueEntry }
  | { kind: 'merged' }
  | { kind: 'left'; at: number; code: string | null; reason: string | null; batchId: string | null; failedChecks: string[]; seen: boolean }
export type QueueObservation = { entry: QueueEntry | null; departure: DepartureEvent | null; state: PullRequestState; now: number }
export type QueueTransition = { key: string; kind: 'merged' } | { key: string; kind: 'left'; reason: string | null }

export const QUEUE_REQUEST_GRACE_MS = 300_000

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

export function nextStanding(previous: QueueStanding, seen: QueueObservation): QueueStanding {
  const { entry, departure, state, now } = seen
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
      return now - previous.at < QUEUE_REQUEST_GRACE_MS ? previous : { kind: 'not-queued' }
    case 'queued':
      return closed ? { kind: 'not-queued' } : { kind: 'left', at: now, code: null, reason: null, batchId: null, failedChecks: [], seen: false }
    case 'merged':
    case 'not-queued':
      return previous
  }
}

export function diffQueue(previous: Record<string, QueueStanding>, next: Record<string, QueueStanding>): QueueTransition[] {
  return Object.entries(next).flatMap(([key, standing]): QueueTransition[] => {
    const before = previous[key]
    // Only a pull request that had a stay in the queue can be reported as merged out of it.
    if (standing.kind === 'merged') {
      return before && before.kind !== 'merged' && before.kind !== 'not-queued' ? [{ key, kind: 'merged' }] : []
    }
    if (standing.kind === 'left' && !(before?.kind === 'left' && before.at === standing.at)) {
      return [{ key, kind: 'left', reason: standing.reason }]
    }
    return []
  })
}

export function isReadyToQueue(state: PullRequestState, standing: QueueStanding): boolean {
  return state === 'open' && standing.kind === 'not-queued'
}

function afterDeparture(previous: QueueStanding, departure: DepartureEvent): QueueStanding {
  if (departure.merged) return { kind: 'merged' }
  if (previous.kind === 'left' && previous.at === departure.at) return previous
  const { at, code, reason, batchId, failedChecks } = departure
  return { kind: 'left', at, code, reason, batchId, failedChecks, seen: false }
}
