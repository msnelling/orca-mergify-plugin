import { type PullRequestRef, pullRequestKey, type RepositoryRef, repositoryKey } from './queue.ts'
import type { FailureSample, Health, Impact } from './test-health.ts'

export type FixTarget =
  | { kind: 'test'; repository: RepositoryRef; testName: string; testId: string | null }
  | { kind: 'check'; pullRequest: PullRequestRef; checkName: string }
/** `workspaceSeen` is whether Orca has listed the workspace since: it may list a new one only after a while. */
export type FixDispatch = { key: string; target: FixTarget; workspaceId: string; branch: string | null; agentStarted: boolean; workspaceSeen: boolean }
export type BriefInput = {
  target: FixTarget
  defaultBranch: string
  /** Whether the agent is to open its pull request as a draft. */
  asDraft: boolean
  verdict: { health: Health; impact: Impact | null } | null
  failures: readonly FailureSample[]
}
export const BRIEF_LIMIT = 4096

const SLUG_LIMIT = 40
// Test names, check names and failure messages are unbounded; each is cut so the rules always fit.
const TEXT_LIMIT = 300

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

export function composeBrief(input: BriefInput): string {
  const { target, defaultBranch, asDraft, verdict, failures } = input
  const head = [taskLine(target), ...(verdict ? [verdictLine(verdict)] : []), rules(defaultBranch, asDraft)].join('\n\n')
  return withSamples(head, failures)
}

function trimHyphens(text: string): string {
  return text.replace(/^-+|-+$/g, '')
}

function taskLine(target: FixTarget): string {
  if (target.kind === 'test') {
    return `Fix the test \`${target.testName.slice(0, TEXT_LIMIT)}\` in ${repositoryKey(target.repository)}.`
  }
  const { repository, number } = target.pullRequest
  return `Fix the check \`${target.checkName.slice(0, TEXT_LIMIT)}\`, which fails on pull request #${number} of ${repositoryKey(repository)}.`
}

function verdictLine({ health, impact }: { health: Health; impact: Impact | null }): string {
  return `Mergify classes it as ${health}${impact ? `, ${impact} impact` : ''}`
}

function rules(defaultBranch: string, asDraft: boolean): string {
  const opening = asDraft ? 'open a draft pull request' : 'open a pull request, ready for review,'
  return [
    'Find and fix the root cause. Do not add retries, skips or sleeps, and do not quarantine or delete the test.',
    'Prove the fix with repeated runs of the test (at least 20 consecutive passes), and say how you ran them.',
    `Work on this branch, which starts from ${defaultBranch}, and ${opening} when the fix is proven.`,
    "To check the test's health from the terminal, use the `mergify` CLI: `mergify ci --help` lists its test commands."
  ].join('\n')
}

// Appends the most frequent samples that fit; the rarest are the ones left out.
function withSamples(head: string, failures: readonly FailureSample[]): string {
  let brief = head
  let separator = '\n\nFailure samples:\n'
  for (const sample of [...failures].sort((a, b) => b.count - a.count)) {
    const next = `${brief}${separator}- ${sample.exceptionType} (${sample.count}x): ${sample.message.slice(0, TEXT_LIMIT)}`
    if (next.length > BRIEF_LIMIT) break
    brief = next
    separator = '\n'
  }
  return brief
}
