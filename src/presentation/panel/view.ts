// The panel's screens, as markup. Nothing here has state or touches the page.
import type { Snapshot, WatchedSummary } from '../protocol.ts'
import { attemptScreen, connectScreen, LOOKING, scanSteps, spokenAttempt } from './connect-view.ts'
import { type Html, html } from './html.ts'
import { CONNECTION, type PanelModel, type Press } from './model.ts'
import { busyLine, button, iconButton, listed, notesOf, refusalAt } from './parts.ts'
import { otherQueues, overview, repositoryScreen } from './repository-view.ts'
import { accountOf, settingsScreen } from './settings-view.ts'
import { loadTests } from './tests-view.ts'

type Connected = Extract<Snapshot, { status: 'connected' }>

/** More names than this are counted instead. */
const NAMED_AT_MOST = 3
const shortName = (repository: string) => repository.slice(repository.indexOf('/') + 1)

function stillWatching(watching: readonly WatchedSummary[]): string {
  if (watching.length === 0) return ''
  const where = watching.length > NAMED_AT_MOST ? `${watching.length} other repositories` : listed(watching.map(({ name }) => shortName(name)))
  return ` You will still hear about your pull requests in ${where}.`
}

function toolbar(model: PanelModel, { repository }: Connected): Html {
  const name = typeof repository === 'object' ? repository.name : ''
  const isOnTests = typeof repository === 'object' && repository.tests !== null && model.tab === 'tests'
  const refresh: Press = isOnTests ? loadTests(name) : { do: 'request', name: 'state.refresh', subject: CONNECTION }
  return html`<header class="toolbar"><h1 title="${name}">${name === '' ? 'Mergify' : shortName(name)}</h1><span class="aside">
    ${iconButton(model, 'refresh-cw', 'Refresh', refresh)}
    ${iconButton(model, 'settings', 'Settings', { do: 'show-settings' })}</span></header>`
}

function connectedScreen(model: PanelModel, snapshot: Connected, now: number): Html {
  const { notes, watching, repository } = snapshot
  const content = () => {
    if (typeof repository === 'object') {
      const isOnQueue = repository.tests === null || model.tab === 'queue'
      return html`${repositoryScreen(model, repository, stillWatching(watching), now)}${isOnQueue && otherQueues(model, watching, now)}`
    }
    if (repository === 'none') return overview(model, watching, now)
    return notes.length === 0 && scanSteps(accountOf(snapshot))
  }
  return html`${toolbar(model, snapshot)}${refusalAt(model, CONNECTION)}${notesOf(notes)}${content()}`
}

function screen(model: PanelModel, now: number): Html {
  const { snapshot, unreachable } = model
  if (snapshot === null) {
    if (!unreachable) return busyLine('Loading')
    return html`<p class="refusal" role="alert">Orca could not reach the plugin's worker.</p><div class="block">${button(model, 'secondary', 'Try again', { do: 'load' })}</div>`
  }
  if (snapshot.status === 'connected') return model.settingsOpen ? settingsScreen(model, snapshot) : connectedScreen(model, snapshot, now)
  return snapshot.attempt ? attemptScreen(model, snapshot.attempt) : connectScreen(model, snapshot)
}

/** What is told to a screen reader as it happens; the rest it finds on the screen, and refusals are alerts of their own. */
function spoken({ snapshot, merged }: PanelModel): string {
  if (snapshot === null) return ''
  if (snapshot.status === 'disconnected') return snapshot.attempt ? spokenAttempt(snapshot.attempt) : ''
  if (merged !== null) return `#${merged} just merged`
  return snapshot.repository === 'unknown' && snapshot.notes.length === 0 ? LOOKING : ''
}

/** The whole panel. A refusal whose subject has gone from the screen is shown at the top. */
export function view(model: PanelModel, now: number): Html {
  const drawn = screen(model, now)
  const isPlaced = model.refusal === null || drawn.markup.includes('role="alert"')
  return html`<p id="spoken" class="spoken" role="status">${spoken(model)}</p>
    ${!isPlaced && html`<p class="refusal" role="alert">${model.refusal?.message ?? ''}</p>`}${drawn}`
}
