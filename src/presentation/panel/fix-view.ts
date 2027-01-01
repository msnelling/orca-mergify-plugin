// What can be done about what failed: on a pull request's card, and in the list of tests.
import type { FixStage } from '../../domain/fix-dispatch.ts'
import type { FixAttempt, FixRequest, FixState } from '../protocol.ts'
import { type Html, html, type Part } from './html.ts'
import type { PanelModel } from './model.ts'
import { ago, badge, button, opener } from './parts.ts'

export type Failure = { key: string; subject: string; canFix: boolean; fix: FixState; request: FixRequest }

const STAGE_BADGE: Record<FixStage, Html> = {
  working: badge('good', 'Agent working'),
  'not-started': badge('warn', 'Agent did not start'),
  open: badge('plain', 'Fix open'),
  merged: badge('good', 'Fix merged'),
  'failed-again': badge('bad', 'Fix did not hold'),
  abandoned: badge('warn', 'Fix abandoned')
}

/** Of a test: what would have another agent sent, while none can be. Empty once one can, as the badge and what is said before it tell why. */
const STAGE_NOTE: Record<FixStage, string> = {
  working: 'Another can be sent if its workspace is removed before it opens a pull request.',
  'not-started': 'Start it in its workspace, or clear this attempt to send another.',
  open: 'Another can be sent if that is closed unmerged, or the test fails after it merges.',
  merged: 'Another can be sent if the test fails again.',
  'failed-again': '',
  abandoned: ''
}

/** One agent at a time: another is offered only once the attempt before it is over without success. */
export function fixControls(model: PanelModel, { key, subject, canFix, fix, request }: Failure): Part {
  const send = (label: string) => button(model, 'primary', label, { do: 'request', name: 'fix.dispatch', input: request, subject }, 'Starting an agent…')
  if (!fix) return canFix && send('Fix with agent')
  return [
    canFix && send('Send again'),
    fix.workspaceId !== null && button(model, 'secondary', 'Open its workspace', { do: 'request', name: 'fix.open', input: { workspaceId: fix.workspaceId }, subject }, 'Opening…'),
    button(model, 'quiet', 'Clear', { do: 'request', name: 'fix.clear', input: { key }, subject }, 'Clearing…')
  ]
}

export function agentBadge(fix: FixState): Html | null {
  return fix && STAGE_BADGE[fix.stage]
}

/** What became of the pull request the agent opened, after its number; nothing while it is open. */
function fateOf({ state, mergedAt }: NonNullable<FixAttempt['pullRequest']>, now: number): string {
  if (state === 'closed') return ', closed unmerged'
  if (state !== 'merged') return ''
  return mergedAt === null ? ', merged' : `, merged ${ago(mergedAt, now)}`
}

/** When the agent was sent and what came of it, then the note of its stage: it stands where the offer of a fix would. */
export function attemptLine(model: PanelModel, fix: FixAttempt, now: number): Html {
  const { stage, at, pullRequest } = fix
  const sent = `Sent to an agent${at === null ? '' : ` ${ago(at, now)}`}`
  const note = STAGE_NOTE[stage]
  if (pullRequest === null) return html`<p class="quiet attempt">${sent}. ${stage === 'abandoned' ? 'Its workspace was removed before it opened a pull request.' : note}</p>`
  return html`<p class="quiet attempt">${sent}, which opened ${opener(model, pullRequest.key, pullRequest.url, html`<i>#${pullRequest.number}</i>`)}${fateOf(pullRequest, now)}.${note !== '' && ` ${note}`}</p>`
}

export function quarantineButton(model: PanelModel, repository: string, testName: string, subject: string): Html {
  return button(model, 'secondary', 'Quarantine', { do: 'request', name: 'test.quarantine', input: { repository, testName }, subject }, 'Quarantining…')
}
