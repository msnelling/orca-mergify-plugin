import { type QueueMerge, type RepositoryRef, repositoryKey } from '../domain/queue.ts'
import type { MergeQueue } from './ports.ts'

/**
 * What the queues have merged lately. It is a nicety: that Mergify refuses to tell is nowhere reported, and what was
 * held stays.
 */
export type MergeHistory = {
  /** Newest first. */
  held(repository: RepositoryRef): QueueMerge[]
  /**
   * Hears which repository with a queue is in focus, however often. Its merges are read when it comes into focus with
   * none held, and when those held are outdated.
   */
  follow(focused: RepositoryRef | null): Promise<void>
  /** Has the repository's merges read again, now if it is in focus or else when it next is. */
  outdate(repository: RepositoryRef): void
  /** Forgets the account whose merges these are. */
  reset(): void
  /** Tells of each reading. */
  subscribe(listener: () => void): () => void
}

const SHOWN = 5

export function createMergeHistory({ mergeQueue }: { mergeQueue: Pick<MergeQueue, 'merges'> }): MergeHistory {
  const listeners = new Set<() => void>()
  /** By repository key. A reset replaces the map, so that an answer still under way can tell it is of the account before. */
  let merges = new Map<string, QueueMerge[]>()
  let outdated = new Set<string>()
  /** The repositories whose merges are being read. */
  let loading = new Set<string>()
  let focusedKey: string | null = null

  async function load(repository: RepositoryRef): Promise<void> {
    const key = repositoryKey(repository)
    const own = merges
    loading.add(key)
    const answer = await mergeQueue.merges(repository, SHOWN)
    if (own !== merges) return
    loading.delete(key)
    if (!answer.ok) return
    own.set(key, answer.value)
    for (const listener of listeners) listener()
  }

  async function follow(focused: RepositoryRef | null): Promise<void> {
    const key = focused && repositoryKey(focused)
    const arrived = key !== focusedKey
    focusedKey = key
    // What becomes outdated during a reading is seen to at its end.
    if (focused === null || key === null || loading.has(key)) return
    if (!outdated.delete(key) && !(arrived && !merges.has(key))) return
    await load(focused)
    if (focusedKey === key) await follow(focused)
  }

  return {
    held: (repository) => merges.get(repositoryKey(repository)) ?? [],
    follow,
    outdate: (repository) => {
      outdated.add(repositoryKey(repository))
    },
    reset: () => {
      merges = new Map()
      outdated = new Set()
      loading = new Set()
      focusedKey = null
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
}
