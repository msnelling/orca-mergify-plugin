import { type PullRequestRef, type PullRequestState, pullRequestKey, type RepositoryRef, repositoryKey } from './queue.ts'

export type FixTarget =
  | { kind: 'test'; repository: RepositoryRef; testName: string; testId: string | null }
  | { kind: 'check'; pullRequest: PullRequestRef; checkName: string }
export type FixTargetOf<Kind extends FixTarget['kind']> = Extract<FixTarget, { kind: Kind }>
/** What has become of the branch an agent worked on. `mergedAt` is in epoch milliseconds, and null unless it merged. */
export type FixPullRequest = { number: number; state: PullRequestState; mergedAt: number | null }
/** The pull request of a branch as GitHub tells of it; `openedAt` is in epoch milliseconds, and null when it does not say. */
export type BranchPullRequest = FixPullRequest & { openedAt: number | null }
/** `awaited` until Orca has listed the workspace, which it may do only after a while; `gone` once it no longer does. */
export type FixWorkspace = 'awaited' | 'listed' | 'gone'
/**
 * One attempt at a target. `at` is when the agent was sent, in epoch milliseconds: null for one sent before that was
 * recorded. `pullRequest` is that of its branch as last looked up, null while it has none.
 */
export type FixDispatch = {
  key: string
  target: FixTarget
  workspaceId: string
  branch: string | null
  agentStarted: boolean
  workspace: FixWorkspace
  at: number | null
  pullRequest: FixPullRequest | null
}
/** `workspaceListed` is whether Orca lists the workspace now; `pullRequest` is that of `branch`, null when it has none. */
export type FixSighting = { workspaceListed: boolean; branch: string; pullRequest: FixPullRequest | null }
/** How far an attempt has come. `failed-again` is a fix that merged, after which the test failed all the same. */
export type FixStage = 'working' | 'not-started' | 'open' | 'merged' | 'failed-again' | 'abandoned'

const SLUG_LIMIT = 40

export function targetRepository(t: FixTarget): RepositoryRef {
  return t.kind === 'test' ? t.repository : t.pullRequest.repository
}

export function fixTargetKey(t: FixTarget): string {
  return t.kind === 'test' ? `test:${repositoryKey(t.repository)}:${t.testName}` : `check:${pullRequestKey(t.pullRequest)}:${t.checkName}`
}

/** Whether its fix went in: from then on, when its target last failed tells how the fix fared. */
export function hasMerged({ pullRequest }: FixDispatch): boolean {
  return pullRequest?.state === 'merged'
}

/** `lastFailureAt` is when the target last failed, in epoch milliseconds: null when that is not known, which says nothing against a fix. */
export function fixStage({ agentStarted, workspace, pullRequest }: FixDispatch, lastFailureAt: number | null): FixStage {
  if (pullRequest?.state === 'merged') {
    const { mergedAt } = pullRequest
    return mergedAt !== null && lastFailureAt !== null && lastFailureAt > mergedAt ? 'failed-again' : 'merged'
  }
  if (pullRequest && pullRequest.state !== 'closed') return 'open'
  if (pullRequest || workspace === 'gone') return 'abandoned'
  return agentStarted ? 'working' : 'not-started'
}

/** Whether the attempt is over without having mended its target. */
export function mayRetry(stage: FixStage): boolean {
  return stage === 'failed-again' || stage === 'abandoned'
}

/** Whether it has yet to deliver a fix. */
export function isUnderWay(stage: FixStage): boolean {
  return stage === 'working' || stage === 'not-started' || stage === 'open'
}

export function attemptAt(attempts: readonly FixDispatch[], target: FixTarget): FixDispatch | undefined {
  const key = fixTargetKey(target)
  return attempts.find((attempt) => attempt.key === key)
}

/** One agent at a target, until the attempt before it is over without success. `lastFailureAt` is as for `fixStage`. */
export function canDispatch(previous: FixDispatch | undefined, lastFailureAt: number | null): boolean {
  return previous === undefined || mayRetry(fixStage(previous, lastFailureAt))
}

/** An earlier attempt may have had a branch of the same name: its pull request was opened before this agent was sent. */
export function ownPullRequest({ at }: FixDispatch, found: BranchPullRequest | null): FixPullRequest | null {
  if (found === null) return null
  const { openedAt, ...pullRequest } = found
  return at !== null && openedAt !== null && openedAt < at ? null : pullRequest
}

/** What tells one attempt at a target from the next: Orca may give a new workspace the id of one that was removed. */
export function attemptKey({ workspaceId, at }: FixDispatch): string {
  return JSON.stringify([workspaceId, at])
}

/**
 * The attempt as a look at it found it. A workspace that is not listed is gone only when it once was. A branch that was
 * not known when the agent was sent is the one the sighting is of.
 */
export function sighted(dispatch: FixDispatch, { workspaceListed, branch, pullRequest }: FixSighting): FixDispatch {
  const workspace = dispatch.workspace === 'gone' || (dispatch.workspace === 'listed' && !workspaceListed) ? 'gone' : workspaceListed ? 'listed' : 'awaited'
  return { ...dispatch, branch: dispatch.branch ?? branch, workspace, pullRequest }
}

/**
 * Whether an attempt is to be forgotten. One at a test is remembered until Mergify calls the test healthy, so that no
 * second agent is sent by mistake. Nothing tells when a check is mended, so one at a check lasts only as long as its
 * workspace or an open pull request.
 */
export function hasEnded(dispatch: FixDispatch, { testHealthy = false }: { testHealthy?: boolean } = {}): boolean {
  if (dispatch.target.kind === 'test') return testHealthy
  return dispatch.workspace === 'gone' && fixStage(dispatch, null) !== 'open'
}

export function testSlug(name: string): string {
  const hyphenated = trimHyphens(name.toLowerCase().replace(/[^a-z0-9]+/g, '-'))
  return trimHyphens(hyphenated.slice(0, SLUG_LIMIT)) || 'test'
}

export function fixWorkspaceName(t: FixTarget): string {
  return `fix-flaky-${testSlug(t.kind === 'test' ? t.testName : t.checkName)}`
}

function trimHyphens(text: string): string {
  return text.replace(/^-+|-+$/g, '')
}
