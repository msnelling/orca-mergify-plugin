import type { OrcaWorkerApi } from 'orca/worker'
import { type LocalWorkspace, ok, type Result, refuse, type Workspaces } from '../../application/ports.ts'

/** A host that records no `hostId`, as for a project-group folder, is this machine. */
const isLocal = ({ hostId }: { hostId: string | null }): boolean => hostId === 'local' || hostId === null

/**
 * Workspaces are known here by the id `workspace.list` gives them. Events also carry a raw id from
 * another namespace, which goes no further than this file.
 */
export function createWorkspaces(orca: OrcaWorkerApi): Workspaces {
  const listeners = new Set<() => void>()
  // Hidden until a reading of the list no longer holds them.
  const removed = new Set<string>()
  let listedBranches = new Map<string, string | null>()
  let truncationLogged = false

  function tell(): void {
    for (const listener of listeners) listener()
  }

  orca.events.on('workspace.created', ({ workspaceListId }) => {
    // A workspace created again under a removed one's id would otherwise stay hidden.
    if (workspaceListId !== undefined) removed.delete(workspaceListId)
    tell()
  })

  orca.events.on('workspace.removed', ({ workspaceListId }) => {
    if (workspaceListId !== undefined) removed.add(workspaceListId)
    tell()
  })

  // Also sent when terminals change, so only another branch counts.
  orca.events.on('workspace.changed', ({ context }) => {
    if (context?.workspaceId === undefined) return
    const listed = listedBranches.get(context.workspaceId)
    if (listed !== undefined && listed !== (context.branch || null)) tell()
  })

  async function local(): Promise<Result<LocalWorkspace[]>> {
    const list = await orca.host.call('workspace.list').catch(() => null)
    if (list === null) return refuse('host-unavailable')
    if (list.truncated && !truncationLogged) {
      truncationLogged = true
      orca.log('workspace.list was truncated at 500 rows; some workspaces are not watched')
    }
    const held = new Set(list.workspaces.map(({ id }) => id))
    for (const id of removed) if (!held.has(id)) removed.delete(id)
    const rows = list.workspaces.filter((row) => isLocal(row) && !removed.has(row.id))
    listedBranches = new Map(rows.map(({ id, branch }) => [id, branch]))
    return ok(rows.map(({ id, projectId, name, path, branch }) => ({ id, projectId: projectId ?? null, name, path, branch })))
  }

  return {
    local,
    projects: async () => {
      try {
        const { projects } = await orca.host.call('project.list')
        return ok(projects.filter((project) => project.kind === 'git' && isLocal(project)).map(({ id, name, path }) => ({ id, name, path })))
      } catch {
        return refuse('host-unavailable')
      }
    },
    focused: async () => {
      let id: string | undefined
      try {
        id = (await orca.host.call('workspace.readContext'))?.workspaceId
      } catch {
        return refuse('host-unavailable')
      }
      if (id === undefined) return ok(null)
      const listed = await local()
      return listed.ok ? ok(listed.value.find((workspace) => workspace.id === id) ?? null) : listed
    },
    open: async (workspaceId) => {
      try {
        await orca.host.call('workspace.open', { workspaceId })
        return ok(undefined)
      } catch {
        return refuse('unavailable')
      }
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
}
