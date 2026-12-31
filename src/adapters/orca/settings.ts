import type { OrcaWorkerApi } from 'orca/worker'
import { ok, type Result, refuse } from '../../application/ports.ts'
import { DEFAULT_SETTINGS, type PluginSettings, settingsFrom } from '../../application/settings.ts'

export type Settings = {
  read(): Promise<PluginSettings>
  /** As last read; the defaults until then. */
  held(): PluginSettings
  change(key: keyof PluginSettings, value: string | number): Promise<Result<void>>
  /** Tells of each change, whether made here or on Orca's own settings page. */
  subscribe(listener: () => void): () => void
}

export function createSettings(orca: OrcaWorkerApi): Settings {
  let held = DEFAULT_SETTINGS

  async function read(): Promise<PluginSettings> {
    held = settingsFrom(await orca.settings.get())
    return held
  }

  return {
    read,
    held: () => held,
    change: async (key, value) => {
      try {
        await orca.settings.set(key, value)
        await read()
        return ok(undefined)
      } catch {
        return refuse('host-unavailable')
      }
    },
    subscribe: (listener) => {
      const subscription = orca.settings.onDidChange(() => {
        // Unread, the change is picked up by the next read.
        void read().then(listener, () => {})
      })
      return () => subscription.dispose()
    }
  }
}
