import type { OrcaWorkerApi } from 'orca/worker'
import { type LocalWorkspace, ok, type Result, refuse, type Workspaces } from '../../application/ports.ts'

/** A host that records no `hostId`, as for a project-group folder, is this machine. */
const isLocal = ({ hostId }: { hostId: string | null }): boolean => hostId === 'local' || hostId === null

function createSubscribers(): { tell(): void; subscribe(listener: () => void): () => void } {
  const listeners = new Set<() => void>()
  return {
    tell: () => {
      for (const listener of listeners) listener()
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
}

/**
 * Workspaces are known here by the id `workspace.list` gives them. Events also carry a raw id from
 * another namespace, which goes no further than this file.
 */
export function createWorkspaces(orca: OrcaWorkerApi): Workspaces {
  const changes = createSubscribers()
  const focusChanges = createSubscribers()
  // Hidden until a reading of the list no longer holds them.
  const removed = new Set<string>()
  let listedBranches = new Map<string, string | null>()
  /** Null when none is; undefined until Orca first tells. */
  let focusedId: string | null | undefined
  let truncationLogged = false

  orca.events.on('workspace.created', ({ workspaceListId }) => {
    // A workspace created again under a removed one's id would otherwise stay hidden.
    if (workspaceListId !== undefined) removed.delete(workspaceListId)
    changes.tell()
  })

  orca.events.on('workspace.removed', ({ workspaceListId }) => {
    if (workspaceListId !== undefined) removed.add(workspaceListId)
    changes.tell()
  })

  // Also sent when terminals change, so only another workspace or another branch counts.
  orca.events.on('workspace.changed', ({ context }) => {
    const id = context?.workspaceId ?? null
    if (id !== focusedId) {
      focusedId = id
      focusChanges.tell()
    }
    if (context === null || id === null) return
    const listed = listedBranches.get(id)
    if (listed !== undefined && listed !== (context.branch || null)) changes.tell()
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
    return ok(rows.map(({ id, projectId, path, branch }) => ({ id, projectId: projectId ?? null, path, branch })))
  }

  return {
    local,
    projects: async () => {
      try {
        const { projects } = await orca.host.call('project.list')
        return ok(projects.filter((project) => project.kind === 'git' && isLocal(project)).map(({ id, path }) => ({ id, path })))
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
        return refuse('host-unavailable')
      }
    },
    subscribe: changes.subscribe,
    subscribeFocus: focusChanges.subscribe
  }
}
