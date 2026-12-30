import type { OrcaWorkerApi } from 'orca/worker'
import { type FixAgentLauncher, type LaunchedFix, ok, type Result, refuse } from '../../application/ports.ts'
import { BRIEF_LIMIT } from '../../domain/fix-dispatch.ts'

/** How Orca names the workspace it kept when its agent failed to start. */
const KEPT_WORKSPACE = /workspace was created: (\S+)/

const DETAIL_LIMIT = 300

export function createFixAgentLauncher(orca: OrcaWorkerApi): FixAgentLauncher {
  /** Orca derives the branch from the name, so only its list can say which it made. */
  async function launched(workspaceId: string, agentStarted: boolean): Promise<Result<LaunchedFix>> {
    const list = await orca.host.call('workspace.list').catch(() => null)
    const branch = list?.workspaces.find(({ id }) => id === workspaceId)?.branch ?? null
    return ok({ workspaceId, branch, agentStarted })
  }

  return {
    launch: async ({ projectId, name, baseBranch, agent, brief }) => {
      if (brief.length > BRIEF_LIMIT) return refuse('brief-too-long')
      try {
        const { workspaceId } = await orca.host.call('workspace.create', { projectId, name, baseBranch, agent, prompt: brief })
        return launched(workspaceId, true)
      } catch (error) {
        const message = error instanceof Error ? error.message : null
        // A second create would duplicate the workspace, so the one Orca kept is the answer.
        const kept = message?.match(KEPT_WORKSPACE)?.[1]
        return kept === undefined ? refuse('setup-failed', message?.slice(0, DETAIL_LIMIT) ?? null) : launched(kept, false)
      }
    }
  }
}
