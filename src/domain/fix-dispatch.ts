import { type PullRequestRef, pullRequestKey, type RepositoryRef, repositoryKey } from './queue.ts'

export type FixTarget =
  | { kind: 'test'; repository: RepositoryRef; testName: string; testId: string | null }
  | { kind: 'check'; pullRequest: PullRequestRef; checkName: string }
/** `workspaceSeen` is whether Orca has listed the workspace since: it may list a new one only after a while. */
export type FixDispatch = { key: string; target: FixTarget; workspaceId: string; branch: string | null; agentStarted: boolean; workspaceSeen: boolean }

const SLUG_LIMIT = 40

export function fixTargetKey(t: FixTarget): string {
  return t.kind === 'test' ? `test:${repositoryKey(t.repository)}:${t.testName}` : `check:${pullRequestKey(t.pullRequest)}:${t.checkName}`
}

export function canDispatch(active: readonly FixDispatch[], target: FixTarget): boolean {
  const key = fixTargetKey(target)
  return !active.some((d) => d.key === key)
}

/**
 * Whether a dispatch is over, by what is known: a fact left out ends nothing. A workspace that is not
 * listed is gone only when it once was.
 */
export function hasEnded({ workspaceSeen }: FixDispatch, { workspaceListed = true, testHealthy = false }: { workspaceListed?: boolean; testHealthy?: boolean }): boolean {
  return (workspaceSeen && !workspaceListed) || testHealthy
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
