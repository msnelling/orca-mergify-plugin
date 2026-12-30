import { USER_TOKEN } from '../../application/ports.ts'
import type { ConnectAttempt, Snapshot } from '../protocol.ts'
import { type Html, html, type Part } from './html.ts'
import { type IconName, icon } from './icons.ts'
import { CONNECTION, type PanelModel } from './model.ts'
import { button, notesOf, refusalAt, withCommands } from './parts.ts'

export const LOOKING = 'Looking through your repositories'

/** What the token field says of what has been typed so far. */
export function tokenHint(draft: string): { text: string; isWrong: boolean; isReady: boolean } {
  const typed = draft.trim()
  if (USER_TOKEN.test(typed)) return { text: 'Looks like a Mergify token.', isWrong: false, isReady: true }
  if (typed === '') return { text: 'Where you are logged in, `mergify auth token` prints it.', isWrong: false, isReady: false }
  if ('mut_'.startsWith(typed)) return { text: 'Personal tokens start with `mut_`', isWrong: false, isReady: false }
  return { text: 'Not a personal token: those start with `mut_`', isWrong: true, isReady: false }
}

function tokenForm({ draft, pending }: PanelModel): Html {
  const { text, isWrong, isReady } = tokenHint(draft)
  const isPending = pending.has('token')
  return html`<form id="token-form">
    <label for="token">Mergify token</label>
    <div class="field">
      <input id="token" type="password" placeholder="mut_…" autocomplete="off" spellcheck="false" aria-describedby="token-hint" aria-invalid="${isWrong ? 'true' : 'false'}">
      <button type="submit" class="primary"${(!isReady || isPending) && html` disabled`}>${isPending ? 'Connecting…' : 'Connect'}</button>
    </div>
    <p id="token-hint" class="${isWrong ? 'hint wrong' : 'hint'}" role="status">${withCommands(text)}</p>
  </form>`
}

export function connectScreen(model: PanelModel, { notes }: Extract<Snapshot, { status: 'disconnected' }>): Html {
  return html`${notesOf(notes)}
    <div class="block intro">
      <h1>Connect to Mergify</h1>
      <p>See where your pull requests are in the merge queue, hear when one fails, and send an agent to fix a flaky test.</p>
      ${button(model, 'primary', 'Connect with Mergify CLI', { do: 'request', name: 'connection.useCli', subject: CONNECTION }, 'Connecting…')}
      ${model.pasting ? tokenForm(model) : button(model, 'secondary', 'Paste a token', { do: 'paste-token' })}
      ${refusalAt(model, CONNECTION)}
      <p class="fine">Your token stays in Orca's encrypted storage and is sent only to Mergify.</p>
    </div>`
}

const CHECKING = 'Checking it with Mergify'
const CREDENTIAL: Record<ConnectAttempt['means'], { busy: string; done: string }> = {
  cli: { busy: 'Reading your CLI login', done: 'Found your CLI login' },
  token: { busy: 'Reading the token', done: 'Token read' }
}

type Progress = 'done' | 'busy' | 'todo' | 'failed'
const PROGRESS: Record<Progress, [IconName, string]> = { done: ['circle-check', 'good'], busy: ['loader-circle', 'turning'], todo: ['circle', 'faint'], failed: ['circle-x', 'bad'] }

function step(progress: Progress, content: Part): Html {
  return html`<li class="row step ${progress}">${icon(...PROGRESS[progress])}<div class="grow">${content}</div></li>`
}

export function attemptScreen(model: PanelModel, { means, step: reached, failure }: ConnectAttempt): Html {
  const failed = failure && html`<strong>${failure.title}</strong>
    <p class="quiet">${withCommands(failure.remedy)}</p>
    <div class="actions">
      ${failure.canRetry && button(model, 'primary', 'Try again', { do: 'retry-connect' })}
      ${button(model, failure.canRetry ? 'secondary' : 'primary', means === 'cli' ? 'Paste a token' : 'Use another token', { do: 'paste-token' })}
    </div>`
  const at = (busy: string) => (failed ? step('failed', failed) : step('busy', busy))
  return html`<header class="block title"><h1>${failure ? 'Not connected' : 'Connecting'}</h1>${button(model, 'quiet', failure ? 'Back' : 'Cancel', { do: 'leave-connect' })}</header>
    <ul>
      ${reached === 'credential' ? at(CREDENTIAL[means].busy) : step('done', CREDENTIAL[means].done)}
      ${reached === 'account' ? at(CHECKING) : step('todo', 'Check it with Mergify')}
      ${step('todo', 'Look through your repositories')}
    </ul>
    ${refusalAt(model, CONNECTION)}`
}

/** The last step: connected, and the first refresh under way. */
export function scanSteps(account: string): Html {
  return html`<ul>${step('done', account)}${step('busy', LOOKING)}</ul>`
}

/** What a screen reader is told of an attempt. */
export function spokenAttempt({ means, step: reached, failure }: ConnectAttempt): string {
  if (failure) return `${failure.title} ${failure.remedy.replaceAll('`', '')}`
  return reached === 'credential' ? CREDENTIAL[means].busy : CHECKING
}
