import {
  type LocatedPullRequest,
  type LocatedRepository,
  ok,
  type OrcaBrowser,
  type PullRequestLocator,
  type Refusal,
  type RefusalCode,
  type Result,
  type TokenImporter,
  USER_TOKEN
} from '../application/ports.ts'
import { type PullRequestState, parseRepositoryKey } from '../domain/queue.ts'
import { isBoolean, isNumber, isString, nullable, oneOf, optional, parseJson, shape } from './guards.ts'
import { type ExecFile, type ExecResult, ExecTimeoutError, ProgramMissingError } from './node-exec.ts'

const TIMEOUT_MS = 15_000
/** A full refresh asks about every workspace, and each `gh` is a process of its own. */
const MAX_GH_AT_ONCE = 6
const GH_NOT_LOGGED_IN_EXIT = 4
const TOKEN_ARGS = ['auth', 'token', '--api-url', 'https://api.mergify.com']
const REPOSITORY_ARGS = ['repo', 'view', '--json', 'nameWithOwner,defaultBranchRef']
const PULL_REQUEST_ARGS = ['pr', 'view', '--json', 'number,state,isDraft,headRefName,url']
// What gh says, with exit 1, when there is nothing to find. Any other failure says nothing either way.
const NO_PULL_REQUEST = /no pull requests? found/i
const NO_GITHUB_REPOSITORY = /not a git repository|no git remotes found|none of the git remotes/i

type WireRepository = { nameWithOwner: string; defaultBranchRef?: { name: string } | null }
type WirePullRequest = {
  number: number
  state: 'OPEN' | 'MERGED' | 'CLOSED'
  isDraft: boolean
  headRefName: string
  url: string
}

const isRepository = shape<WireRepository>({
  nameWithOwner: isString,
  defaultBranchRef: optional(nullable(shape<{ name: string }>({ name: isString })))
})

const isPullRequest = shape<WirePullRequest>({
  number: isNumber,
  state: oneOf<WirePullRequest['state']>({ OPEN: true, MERGED: true, CLOSED: true }),
  isDraft: isBoolean,
  headRefName: isString,
  url: isString
})

function toRepository(json: unknown): LocatedRepository | null {
  if (!isRepository(json)) return null
  const repository = parseRepositoryKey(json.nameWithOwner)
  return repository && { repository, defaultBranch: json.defaultBranchRef?.name ?? '' }
}

function stateOf({ state, isDraft }: WirePullRequest): PullRequestState {
  if (state === 'MERGED') return 'merged'
  if (state === 'CLOSED') return 'closed'
  return isDraft ? 'draft' : 'open'
}

function toPullRequest(json: unknown): LocatedPullRequest | null {
  if (!isPullRequest(json)) return null
  const { number, headRefName, url } = json
  return { number, state: stateOf(json), headBranch: headRefName, url }
}

type Program = NonNullable<Refusal['program']>

/** Names the program only: its output and its error may hold a token. */
function refusedBy(program: Program, code: RefusalCode): Result<never> {
  return { ok: false, refusal: { code, detail: null, program } }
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

export function createLocalCli({ execFile }: { execFile: ExecFile }): PullRequestLocator & TokenImporter & OrcaBrowser {
  // `forget` replaces the map, so a lookup still under way fills the discarded one.
  let answers = new Map<string, unknown>()
  const ghTurn = createLimiter(MAX_GH_AT_ONCE)

  async function cached<T>(key: string, fresh: boolean, ask: () => Promise<Result<T>>): Promise<Result<T>> {
    const cache = answers
    if (!fresh && cache.has(key)) return ok(cache.get(key) as T)
    const answer = await ask()
    if (answer.ok) cache.set(key, answer.value)
    return answer
  }

  async function run(program: Program, args: readonly string[], options: { cwd?: string } = {}): Promise<Result<ExecResult>> {
    try {
      return ok(await execFile(program, args, { ...options, timeoutMs: TIMEOUT_MS }))
    } catch (error) {
      if (error instanceof ProgramMissingError) return refusedBy(program, 'cli-missing')
      if (error instanceof ExecTimeoutError) return refusedBy(program, 'unavailable')
      return refusedBy(program, 'unknown')
    }
  }

  async function gh<T>(
    cwd: string,
    args: readonly string[],
    parse: (json: unknown) => T | null,
    absent: RegExp
  ): Promise<Result<T | null>> {
    const ran = await ghTurn(() => run('gh', args, { cwd }))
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

  async function pullRequestOf(path: string, branch: string): Promise<Result<LocatedPullRequest | null>> {
    // `--` keeps a branch that looks like a flag from being read as one.
    const answer = await gh(path, [...PULL_REQUEST_ARGS, '--', branch], toPullRequest, NO_PULL_REQUEST)
    // gh reads `123` or `#123` as a pull request number, so the answer may be about another branch.
    return answer.ok && answer.value && answer.value.headBranch !== branch ? ok(null) : answer
  }

  // Plugins have no call of their own for this: Orca's browser is driven by its command line tool.
  async function openTab(url: string, workspaceId: string): Promise<Result<void>> {
    const ran = await run('orca', ['browser', 'tab', 'create', '--url', url, '--worktree', workspaceId, '--focus', '--json'])
    if (!ran.ok) return ran
    return ran.value.exitCode === 0 ? ok(undefined) : refusedBy('orca', 'unknown')
  }

  return {
    openTab,
    repository: (path) => cached(JSON.stringify([path]), false, () => gh(path, REPOSITORY_ARGS, toRepository, NO_GITHUB_REPOSITORY)),
    pullRequest: (path, branch, options) => cached(JSON.stringify([path, branch]), options?.fresh ?? false, () => pullRequestOf(path, branch)),
    forget: () => {
      answers = new Map()
    },
    importToken
  }
}
