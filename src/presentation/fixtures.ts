// Snapshots shared by the panel's tests and its check scenarios.
import type { Snapshot } from './protocol.ts'

export const disconnected: Snapshot = { status: 'disconnected' }

export const empty: Snapshot = {
  status: 'connected',
  queue: [],
  ready: [],
  notes: [],
  unseenDepartures: 0,
  tests: { repositories: [], selected: null, note: null, rows: [] }
}
