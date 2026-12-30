import type { OrcaWorkerApi } from 'orca/worker'
import type { PollIntervals } from '../../application/ports.ts'

export type PluginSettings = { intervals: PollIntervals; agent: string }

/** A poll interval setting, with the default and bounds orca-plugin.json declares for it. */
type Seconds = { key: string; fallback: number; minimum: number; maximum: number }

export const ACTIVE_POLL: Seconds = { key: 'activePollSeconds', fallback: 30, minimum: 10, maximum: 600 }
export const IDLE_POLL: Seconds = { key: 'idlePollSeconds', fallback: 300, minimum: 60, maximum: 3600 }
export const AGENT_KEY = 'fixAgent'
export const DEFAULT_AGENT = 'claude'

export function createSettings(orca: OrcaWorkerApi): { read(): Promise<PluginSettings> } {
  return {
    read: async () => {
      const stored = await orca.settings.get()
      const milliseconds = ({ key, fallback, minimum, maximum }: Seconds) => {
        const value = stored[key]
        return 1000 * (typeof value === 'number' ? Math.min(Math.max(value, minimum), maximum) : fallback)
      }
      const agent = stored[AGENT_KEY]
      return {
        intervals: { activeMs: milliseconds(ACTIVE_POLL), idleMs: milliseconds(IDLE_POLL) },
        agent: typeof agent === 'string' && agent !== '' ? agent : DEFAULT_AGENT
      }
    }
  }
}
