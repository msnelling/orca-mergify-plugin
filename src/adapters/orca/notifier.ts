import type { OrcaWorkerApi } from 'orca/worker'
import type { Notice, Notifier } from '../../application/ports.ts'

export function createNotifier(orca: OrcaWorkerApi, format: (notice: Notice) => { title: string; body?: string }): Notifier {
  return {
    notify: async (notice) => {
      const { title, body } = format(notice)
      try {
        await orca.host.call('notifications.show', body === undefined ? { title } : { title, body })
      } catch {
        // A notification is best effort: what it reports is already in the panel.
      }
    }
  }
}
