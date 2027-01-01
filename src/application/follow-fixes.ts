import { attemptKey, type FixDispatch, type FixPullRequest, type FixSighting, hasMerged, ownPullRequest, targetRepository } from '../domain/fix-dispatch.ts'
import type { PullRequestLocator, Refusal, Result } from './ports.ts'
import { ok } from './ports.ts'

/** By `attemptKey`, so that what was seen of one attempt is never told of the one that follows it. */
export type FixSightings = ReadonlyMap<string, FixSighting>
export type FixLookout = {
  /**
   * What is to be seen of each attempt; `listedWorkspaces` has, by id, the branch each workspace is on. An attempt
   * whose branch is not known, or could not be asked about, is left out and so stays as it was: a workspace that went
   * says nothing until it is known what became of its branch. `report` hears of each refusal.
   */
  look(dispatches: readonly FixDispatch[], listedWorkspaces: ReadonlyMap<string, string | null>, report: (refusal: Refusal) => void): Promise<FixSightings>
}

/** Each answer costs a run of `gh`, so what is told of a fix may lag GitHub by this much. */
const PULL_REQUEST_MAX_AGE_MS = 60_000

export function createFixLookout({ locator }: { locator: PullRequestLocator }): FixLookout {
  /** A merge is final, so a fix that merged is not asked about again. */
  async function pullRequestOf(dispatch: FixDispatch, branch: string): Promise<Result<FixPullRequest | null>> {
    if (hasMerged(dispatch)) return ok(dispatch.pullRequest)
    const found = await locator.branchPullRequest(targetRepository(dispatch.target), branch, { maxAgeMs: PULL_REQUEST_MAX_AGE_MS })
    return found.ok ? ok(ownPullRequest(dispatch, found.value)) : found
  }

  return {
    look: async (dispatches, listedWorkspaces, report) => {
      // Orca tells the branch of a new workspace only once it lists it, which may be after the agent was sent.
      const known = dispatches.flatMap((dispatch) => {
        const branch = dispatch.branch ?? listedWorkspaces.get(dispatch.workspaceId) ?? null
        return branch === null ? [] : [{ dispatch, branch }]
      })
      const asked = await Promise.all(known.map(async ({ dispatch, branch }) => ({ dispatch, branch, found: await pullRequestOf(dispatch, branch) })))
      const sightings = new Map<string, FixSighting>()
      for (const { dispatch, branch, found } of asked) {
        if (found.ok) sightings.set(attemptKey(dispatch), { workspaceListed: listedWorkspaces.has(dispatch.workspaceId), branch, pullRequest: found.value })
        else report(found.refusal)
      }
      return sightings
    }
  }
}
