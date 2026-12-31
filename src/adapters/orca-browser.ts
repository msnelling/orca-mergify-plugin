import { ok, type OrcaBrowser, type Result } from '../application/ports.ts'
import { isString, arrayOf, parseJson, shape } from './guards.ts'
import type { ExecFile } from './node-exec.ts'
import { programRunner, refusedBy } from './program.ts'

type Page = { browserPageId: string; url: string }

const isAnswer = shape<{ result: { tabs: Page[] } }>({ result: shape<{ tabs: Page[] }>({ tabs: arrayOf(shape<Page>({ browserPageId: isString, url: isString })) }) })
const PULL_REQUEST = /^https:\/\/[^/]+\/[^/]+\/[^/]+\/pull\/\d+/

/** The pull request a page is of, whichever of its tabs is on show; null for any other page. */
const pullRequestOf = (url: string) => PULL_REQUEST.exec(url)?.[0] ?? null

/** Plugins have no call of their own for Orca's browser: it is driven by its command line tool. */
export function createOrcaBrowser({ execFile }: { execFile: ExecFile }): OrcaBrowser {
  const run = programRunner(execFile)

  async function browser(...args: string[]): Promise<Result<string>> {
    const ran = await run('orca', ['browser', 'tab', ...args, '--json'])
    if (!ran.ok) return ran
    return ran.value.exitCode === 0 ? ok(ran.value.stdout) : refusedBy('orca', 'unknown')
  }

  async function pagesIn(workspaceId: string): Promise<Result<Page[]>> {
    const listed = await browser('list', '--worktree', workspaceId)
    if (!listed.ok) return listed
    const answer = parseJson(listed.value)
    return isAnswer(answer) ? ok(answer.result.tabs) : refusedBy('orca', 'unexpected-response')
  }

  return {
    openPullRequest: async (url, workspaceId) => {
      const pages = await pagesIn(workspaceId)
      if (!pages.ok) return pages
      const wanted = pullRequestOf(url)
      const open = pages.value.filter((page) => pullRequestOf(page.url) !== null)
      const same = open.find((page) => pullRequestOf(page.url) === wanted)
      const beside = same ?? open[0]
      if (beside) {
        const shown = await browser('switch', '--page', beside.browserPageId, '--worktree', workspaceId, '--focus')
        if (!shown.ok || same) return shown.ok ? ok(undefined) : shown
      }
      // A new page goes to the pane in front, which now is that of the pull request already open.
      const created = await browser('create', '--url', url, '--worktree', workspaceId, ...(beside ? [] : ['--split', 'right']), '--focus')
      return created.ok ? ok(undefined) : created
    }
  }
}
