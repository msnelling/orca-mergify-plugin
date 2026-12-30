import type { OrcaWorkerApi } from 'orca/worker'
import type { StatusBar } from '../../application/ports.ts'

const ITEM_ID = 'queue'

/** The longest text and tooltip the host accepts. */
const TEXT_LIMIT = 64
const TOOLTIP_LIMIT = 256

export function createStatusBar(orca: OrcaWorkerApi): StatusBar {
  let shown: string | null = null

  return {
    show: async ({ text, tone, tooltip }) => {
      const update = { id: ITEM_ID, text: text.slice(0, TEXT_LIMIT), tone, tooltip: tooltip.slice(0, TOOLTIP_LIMIT) }
      const sending = JSON.stringify(update)
      if (sending === shown) return
      shown = sending
      try {
        await orca.host.call('statusBar.update', update)
      } catch {
        // Forgotten, so that the next show sends it again.
        if (shown === sending) shown = null
      }
    }
  }
}
