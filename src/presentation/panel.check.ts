// `orca plugin check` renders the panel once per scenario. Each stubs the one request the panel
// makes on mount, with the snapshots the panel's tests use.
import { defineCheck } from 'orca/testing'
import { backlog, disconnected, empty, failed, featureAbsent, queued } from './fixtures.ts'

export default defineCheck({
  notConnected: { requests: { 'state.get': disconnected } },
  empty: { requests: { 'state.get': empty } },
  queued: { requests: { 'state.get': queued } },
  failed: { requests: { 'state.get': failed } },
  backlog: { requests: { 'state.get': backlog } },
  featureAbsent: { requests: { 'state.get': featureAbsent } }
})
