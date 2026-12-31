// What can be done about what failed: on a pull request's card, and in the list of tests.
import type { FixRequest, FixState } from '../protocol.ts'
import type { Html, Part } from './html.ts'
import type { PanelModel } from './model.ts'
import { badge, button } from './parts.ts'

export type Failure = { key: string; subject: string; canFix: boolean; fix: FixState; request: FixRequest }

export function fixControls(model: PanelModel, { key, subject, canFix, fix, request }: Failure): Part {
  if (fix) {
    return [
      button(model, 'secondary', 'Open its workspace', { do: 'request', name: 'fix.open', input: { workspaceId: fix.workspaceId }, subject }, 'Opening…'),
      button(model, 'quiet', 'Clear', { do: 'request', name: 'fix.clear', input: { key }, subject }, 'Clearing…')
    ]
  }
  return canFix && button(model, 'primary', 'Fix with agent', { do: 'request', name: 'fix.dispatch', input: request, subject }, 'Starting an agent…')
}

export function agentBadge(fix: FixState): Html | null {
  return fix && (fix.agentStarted ? badge('good', 'Agent working') : badge('warn', 'Agent did not start'))
}

export function quarantineButton(model: PanelModel, repository: string, testName: string, subject: string): Html {
  return button(model, 'secondary', 'Quarantine', { do: 'request', name: 'test.quarantine', input: { repository, testName }, subject }, 'Quarantining…')
}
