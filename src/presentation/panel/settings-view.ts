import { AGENTS, BROWSERS, FIX_PULL_REQUESTS, type PluginSettings, PULL_REQUESTS_FROM } from '../../application/settings.ts'
import type { Snapshot } from '../protocol.ts'
import { type Html, html, type Part } from './html.ts'
import { CONNECTION, isSettingPending, type PanelModel, settingSubject } from './model.ts'
import { button, iconButton, refusalAt } from './parts.ts'

type Connected = Extract<Snapshot, { status: 'connected' }>

export const accountOf = ({ login }: Connected) => (login === null ? 'Connected to Mergify' : `Signed in as ${login}`)

type Option = { value: string | number; label: string }

const BROWSER_LABELS: Record<PluginSettings['openPullRequestsIn'], string> = { 'system browser': 'Your default browser', 'orca browser': 'A pane in Orca' }
const PULL_REQUESTS_FROM_LABELS: Record<PluginSettings['showPullRequestsFrom'], string> = { 'just me': 'Just me', everyone: 'Everyone' }
const AGENT_LABELS: Record<PluginSettings['fixAgent'], string> = {
  claude: 'Claude', codex: 'Codex', gemini: 'Gemini', opencode: 'OpenCode', cursor: 'Cursor', copilot: 'Copilot'
}
const FIX_PULL_REQUEST_LABELS: Record<PluginSettings['fixPullRequestsAs'], string> = { 'ready for review': 'Ready for review', draft: 'Draft' }
const ACTIVE_CHOICES = [10, 30, 60, 120, 300, 600]
const IDLE_CHOICES = [60, 300, 600, 1800, 3600]

function interval(seconds: number): string {
  const [count, unit] = seconds % 3600 === 0 ? [seconds / 3600, 'hour'] : seconds % 60 === 0 ? [seconds / 60, 'minute'] : [seconds, 'second']
  return `${count} ${unit}${count === 1 ? '' : 's'}`
}

/** Also offers the value that is set, which may be another on Orca's own settings page. */
function intervals(choices: readonly number[], set: number): Option[] {
  return [...new Set([...choices, set])].sort((a, b) => a - b).map((value) => ({ value, label: interval(value) }))
}

function labelled<Value extends string>(values: readonly Value[], labels: Record<Value, string>): Option[] {
  return values.map((value) => ({ value, label: labels[value] }))
}

function setting(model: PanelModel, settings: PluginSettings, key: keyof PluginSettings, label: string, options: readonly Option[], hint: Part = null): Html {
  const id = `setting-${key}`
  return html`<div class="setting"><label for="${id}">${label}</label>
    <select id="${id}" name="${key}"${isSettingPending(model, key) && html` aria-disabled="true"`}>${options.map(
      ({ value, label: said }) => html`<option value="${value}"${settings[key] === value && html` selected`}>${said}</option>`
    )}</select>${hint}${refusalAt(model, settingSubject(key))}</div>`
}

export function settingsScreen(model: PanelModel, snapshot: Connected): Html {
  const { settings } = snapshot
  const signIn = settings.openPullRequestsIn === 'orca browser' && html`<p class="fine">Private pull requests need you to be signed in to GitHub in Orca's browser.</p>`
  return html`<header class="block title">${iconButton(model, 'arrow-left', 'Back', { do: 'hide-settings' })}<h1>Settings</h1></header>
    <div class="block">
      ${setting(model, settings, 'openPullRequestsIn', 'Open pull requests in', labelled(BROWSERS, BROWSER_LABELS), signIn)}
      ${setting(model, settings, 'showPullRequestsFrom', 'Show pull requests from', labelled(PULL_REQUESTS_FROM, PULL_REQUESTS_FROM_LABELS))}
      ${setting(model, settings, 'fixAgent', 'Fix tests with', labelled(AGENTS, AGENT_LABELS))}
      ${setting(model, settings, 'fixPullRequestsAs', 'Open fix pull requests as', labelled(FIX_PULL_REQUESTS, FIX_PULL_REQUEST_LABELS))}
      ${setting(model, settings, 'activePollSeconds', 'While you have something queued, check every', intervals(ACTIVE_CHOICES, settings.activePollSeconds))}
      ${setting(model, settings, 'idlePollSeconds', 'The rest of the time, check every', intervals(IDLE_CHOICES, settings.idlePollSeconds))}
    </div>
    <div class="block account"><p class="grow">${accountOf(snapshot)}</p>${button(model, 'secondary', 'Disconnect', { do: 'request', name: 'connection.disconnect', subject: CONNECTION }, 'Disconnecting…')}</div>
    ${refusalAt(model, CONNECTION)}`
}
