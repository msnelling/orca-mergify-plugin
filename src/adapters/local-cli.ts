import {
  type Clock,
  type LocatedPullRequest,
  type LocatedRepository,
  ok,
  type PullRequestAuthors,
  type PullRequestLocator,
  type Result,
  type TokenImporter,
  USER_TOKEN
} from '../application/ports.ts'
import type { BranchPullRequest } from '../domain/fix-dispatch.ts'
import { type ChecksTally, type PullRequestState, parseRepositoryKey, repositoryKey } from '../domain/queue.ts'
import { arrayOf, isBoolean, isNumber, isString, nullable, oneOf, optional, parseJson, shape } from './guards.ts'
import type { ExecFile } from './node-exec.ts'
import { programRunner, refusedBy } from './program.ts'

/** A full refresh asks about every workspace, and each `gh` is a process of its own. */
const MAX_GH_AT_ONCE = 6
const GH_NOT_LOGGED_IN_EXIT = 4
const TOKEN_ARGS = ['auth', 'token', '--api-url', 'https://api.mergify.com']
const REPOSITORY_ARGS = ['repo', 'view', '--json', 'nameWithOwner,defaultBranchRef']
const PULL_REQUEST_FIELDS = 'number,state,isDraft,headRefName,url,title,updatedAt,baseRefName'
const BRANCH_FIELDS = 'number,state,isDraft,headRefName,createdAt,mergedAt'
/** `search` is in GitHub's syntax, and sorted so that the limit cuts off the oldest. A list with checks takes gh up to a tenth of a second for each pull request. */
const LISTS: Record<PullRequestAuthors, { limit: number; search: string }> = {
  me: { limit: 100, search: 'author:@me sort:created-desc' },
  others: { limit: 50, search: '-author:@me -author:app/mergify sort:created-desc' }
}
// What gh says when the token may not read a field, for which it refuses the whole pull request.
const NO_ACCESS = /resource not accessible/i
// What gh says, with exit 1, when there is nothing to find. Any other failure says nothing either way.
const NO_PULL_REQUEST = /no pull requests? found|could not resolve to a pullrequest/i
const NO_GITHUB_REPOSITORY = /not a git repository|no git remotes found|none of the git remotes/i

type WireRepository = { nameWithOwner: string; defaultBranchRef?: { name: string } | null }
type WirePullRequest = {
  number: number
  state: 'OPEN' | 'MERGED' | 'CLOSED'
  isDraft: boolean
  headRefName: string
  url: string
  title?: string
  updatedAt?: string
  baseRefName?: string
}
type WireBranchPullRequest = Pick<WirePullRequest, 'number' | 'state' | 'isDraft' | 'headRefName'> & { createdAt?: string; mergedAt?: string | null }
type WireCheckRun = { name: string; workflowName?: string | null; status: string; conclusion?: string | null; startedAt?: string | null }
type WireCommitStatus = { context: string; state: string; startedAt?: string | null }
type WireCheck = WireCheckRun | WireCommitStatus

const isRepository = shape<WireRepository>({
  nameWithOwner: isString,
  defaultBranchRef: optional(nullable(shape<{ name: string }>({ name: isString })))
})

const isWireState = oneOf<WirePullRequest['state']>({ OPEN: true, MERGED: true, CLOSED: true })

const isPullRequest = shape<WirePullRequest>({
  number: isNumber,
  state: isWireState,
  isDraft: isBoolean,
  headRefName: isString,
  url: isString,
  title: optional(isString),
  updatedAt: optional(isString),
  baseRefName: optional(isString)
})

const isPullRequestList = arrayOf(isPullRequest)

const isBranchPullRequest = shape<WireBranchPullRequest>({
  number: isNumber,
  state: isWireState,
  isDraft: isBoolean,
  headRefName: isString,
  createdAt: optional(isString),
  mergedAt: optional(nullable(isString))
})

const isCheckRun = shape<WireCheckRun>({
  name: isString,
  workflowName: optional(nullable(isString)),
  status: isString,
  conclusion: optional(nullable(isString)),
  startedAt: optional(nullable(isString))
})
const isCommitStatus = shape<WireCommitStatus>({ context: isString, state: isString, startedAt: optional(nullable(isString)) })
const isRollup = arrayOf((value): value is WireCheck => isCheckRun(value) || isCommitStatus(value))

const PASSED = new Set(['SUCCESS', 'SKIPPED', 'NEUTRAL'])
/** A stale check never concluded. */
const RUNNING = new Set(['PENDING', 'EXPECTED', 'STALE'])

function toRepository(json: unknown): LocatedRepository | null {
  if (!isRepository(json)) return null
  const repository = parseRepositoryKey(json.nameWithOwner)
  return repository && { repository, defaultBranch: json.defaultBranchRef?.name ?? '' }
}

function stateOf({ state, isDraft }: Pick<WirePullRequest, 'state' | 'isDraft'>): PullRequestState {
  if (state === 'MERGED') return 'merged'
  if (state === 'CLOSED') return 'closed'
  return isDraft ? 'draft' : 'open'
}

function timeOf(text: string | null | undefined): number | null {
  const at = Date.parse(text ?? '')
  return Number.isNaN(at) ? null : at
}

/** The word GitHub has for where a check stands: a run only has a conclusion once it is completed. */
function verdictOf(check: WireCheck): string {
  if ('context' in check) return check.state
  return check.status === 'COMPLETED' ? (check.conclusion ?? '') : 'PENDING'
}

function outcomeOf(check: WireCheck): keyof ChecksTally {
  const verdict = verdictOf(check)
  if (PASSED.has(verdict)) return 'passed'
  return RUNNING.has(verdict) ? 'running' : 'failed'
}

/** A run that is still to start comes after any that did; gh gives it no time, or that of the year 1. */
function startOf(check: WireCheck): number {
  const at = timeOf(check.startedAt)
  if (at !== null && at > 0) return at
  return outcomeOf(check) === 'running' ? Number.MAX_SAFE_INTEGER : 0
}

const identityOf = (check: WireCheck) => JSON.stringify('context' in check ? [check.context] : [check.workflowName ?? '', check.name])

/** Counts the latest run of each check. Null when the answer is not understood. */
function tallyOf(rollup: unknown): ChecksTally | null {
  if (!isRollup(rollup)) return null
  const latest = new Map([...rollup].sort((a, b) => startOf(a) - startOf(b)).map((check) => [identityOf(check), check]))
  const tally: ChecksTally = { passed: 0, failed: 0, running: 0 }
  for (const check of latest.values()) tally[outcomeOf(check)] += 1
  return tally
}

function located(json: WirePullRequest): LocatedPullRequest {
  const { number, headRefName, url, title = '', updatedAt, baseRefName = null } = json
  // Judged by itself: checks that are not understood must not cost the pull request.
  const rollup = 'statusCheckRollup' in json ? json.statusCheckRollup : null
  return { number, state: stateOf(json), headBranch: headRefName, url, title, updatedAt: timeOf(updatedAt), checks: tallyOf(rollup), base: baseRefName }
}

const toPullRequest = (json: unknown) => (isPullRequest(json) ? located(json) : null)
/** With its branch, by which to tell that it is the one asked for. */
const toBranchPullRequest = (json: unknown): (BranchPullRequest & { headBranch: string }) | null =>
  isBranchPullRequest(json) ? { number: json.number, state: stateOf(json), openedAt: timeOf(json.createdAt), mergedAt: timeOf(json.mergedAt), headBranch: json.headRefName } : null
const toPullRequests = (json: unknown) => (isPullRequestList(json) ? json.map(located) : null)

/** gh reads `123` or `#123` as a pull request number, so its answer may be about another branch than the one asked for. */
function ofBranch<T extends { headBranch: string }>(answer: Result<T | null>, branch: string): Result<T | null> {
  return answer.ok && answer.value && answer.value.headBranch !== branch ? ok(null) : answer
}

/** Runs at most `limit` tasks at once, the others in the order they came. */
function createLimiter(limit: number): <T>(task: () => Promise<T>) => Promise<T> {
  let running = 0
  const waiting: (() => void)[] = []
  return async (task) => {
    if (running < limit) running += 1
    else await new Promise<void>((resolve) => waiting.push(resolve))
    try {
      return await task()
    } finally {
      const next = waiting.shift()
      // The one that waited longest takes over the place, so the count stays as it is.
      if (next) next()
      else running -= 1
    }
  }
}

export function createLocalCli({ execFile, clock }: { execFile: ExecFile; clock: Clock }): PullRequestLocator & TokenImporter {
  // `forget` replaces the map, so a lookup still under way fills the discarded one.
  let answers = new Map<string, { value: unknown; askedAt: number }>()
  /** Until gh refuses them, as it does with a token that may not read checks; `forget` has it asked for them again. */
  let canReadChecks = true
  const run = programRunner(execFile)
  const ghTurn = createLimiter(MAX_GH_AT_ONCE)

  async function cached<T>(key: string, maxAgeMs: number, ask: () => Promise<Result<T>>): Promise<Result<T>> {
    const cache = answers
    const held = cache.get(key)
    const askedAt = clock.now()
    // Absolute, as the clock may have been set back since.
    if (held && Math.abs(askedAt - held.askedAt) < maxAgeMs) return ok(held.value as T)
    const answer = await ask()
    if (answer.ok) cache.set(key, { value: answer.value, askedAt })
    return answer
  }

  const gh = (args: readonly string[], cwd?: string) => ghTurn(() => run('gh', args, { cwd }))

  function read<T>(ran: Awaited<ReturnType<typeof run>>, parse: (json: unknown) => T | null, absent: RegExp): Result<T | null> {
    if (!ran.ok) return ran
    const { exitCode, stdout, stderr } = ran.value
    if (exitCode === GH_NOT_LOGGED_IN_EXIT) return refusedBy('gh', 'cli-not-logged-in')
    if (exitCode !== 0) return exitCode === 1 && absent.test(stderr) ? ok(null) : refusedBy('gh', 'unknown')
    const value = parse(parseJson(stdout))
    return value === null ? refusedBy('gh', 'unexpected-response') : ok(value)
  }

  async function importToken(): Promise<Result<string>> {
    const ran = await run('mergify', TOKEN_ARGS)
    if (!ran.ok) return ran
    const token = ran.value.stdout.trim()
    return ran.value.exitCode === 0 && USER_TOKEN.test(token) ? ok(token) : refusedBy('mergify', 'cli-not-logged-in')
  }

  /** Asks with the checks, or without them where they may not be read. */
  async function askWithChecks(argsFor: (fields: string) => readonly string[], cwd?: string): ReturnType<typeof gh> {
    const ran = await gh(argsFor(canReadChecks ? `${PULL_REQUEST_FIELDS},statusCheckRollup` : PULL_REQUEST_FIELDS), cwd)
    if (!ran.ok || ran.value.exitCode === 0 || !NO_ACCESS.test(ran.value.stderr)) return ran
    canReadChecks = false
    return gh(argsFor(PULL_REQUEST_FIELDS), cwd)
  }

  /** By the name the repository has now: a checkout may still know it by an earlier one, for which a search finds nothing. */
  async function openPullRequestsOf(repository: string, from: PullRequestAuthors): Promise<Result<LocatedPullRequest[]>> {
    const { limit, search } = LISTS[from]
    const ran = await askWithChecks((fields) => ['pr', 'list', '-R', repository, '--state', 'open', '--limit', `${limit}`, '--json', fields, `--search=${search}`])
    const answer = read(ran, toPullRequests, NO_PULL_REQUEST)
    return answer.ok ? ok(answer.value ?? []) : answer
  }

  async function numbered(repository: string, number: number): Promise<Result<LocatedPullRequest | null>> {
    return read(await askWithChecks((fields) => ['pr', 'view', '-R', repository, '--json', fields, '--', `${number}`]), toPullRequest, NO_PULL_REQUEST)
  }

  async function pullRequestOf(path: string, branch: string): Promise<Result<LocatedPullRequest | null>> {
    // `--` keeps a branch that looks like a flag from being read as one.
    const ran = await askWithChecks((fields) => ['pr', 'view', '--json', fields, '--', branch], path)
    return ofBranch(read(ran, toPullRequest, NO_PULL_REQUEST), branch)
  }

  async function branchPullRequestOf(repository: string, branch: string): Promise<Result<BranchPullRequest | null>> {
    const answer = ofBranch(read(await gh(['pr', 'view', '-R', repository, '--json', BRANCH_FIELDS, '--', branch]), toBranchPullRequest, NO_PULL_REQUEST), branch)
    if (!answer.ok || answer.value === null) return answer
    const { headBranch: _, ...pullRequest } = answer.value
    return ok(pullRequest)
  }

  return {
    repository: (path) => cached(JSON.stringify([path]), Infinity, async () => read(await gh(REPOSITORY_ARGS, path), toRepository, NO_GITHUB_REPOSITORY)),
    pullRequest: (path, branch, options) => cached(JSON.stringify([path, branch]), options?.maxAgeMs ?? Infinity, () => pullRequestOf(path, branch)),
    pullRequestByNumber: ({ repository, number }, options) => cached(JSON.stringify(['number', repositoryKey(repository), number]), options?.maxAgeMs ?? Infinity, () => numbered(repositoryKey(repository), number)),
    openPullRequests: (repository, { from, maxAgeMs = Infinity }) => cached(JSON.stringify(['open', repositoryKey(repository), from]), maxAgeMs, () => openPullRequestsOf(repositoryKey(repository), from)),
    branchPullRequest: (repository, branch, options) => cached(JSON.stringify(['branch', repositoryKey(repository), branch]), options?.maxAgeMs ?? Infinity, () => branchPullRequestOf(repositoryKey(repository), branch)),
    forget: () => {
      answers = new Map()
      canReadChecks = true
    },
    importToken
  }
}
