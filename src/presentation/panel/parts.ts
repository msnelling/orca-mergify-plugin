// What the screens share.
import { type Html, html, type Part } from './html.ts'
import { type IconName, icon } from './icons.ts'
import type { PanelModel, Press, Tab } from './model.ts'

/** `merge` is the green Orca gives to merging. */
export type Look = 'merge' | 'primary' | 'secondary' | 'quiet'

const list = new Intl.ListFormat('en-GB', { type: 'conjunction' })
export const listed = (names: readonly string[]) => list.format(names)
export const capitalised = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

export function pressable(model: PanelModel, press: Press): Html {
  const key = JSON.stringify(press)
  return html`data-press="${key}"${model.pending.has(key) && html` aria-disabled="true"`}`
}

export const isPending = (model: PanelModel, press: Press) => model.pending.has(JSON.stringify(press))

/** `busy` is what the button says until the worker has answered; `about` tells it from others like it where it is read out alone. */
export function button(model: PanelModel, look: Look, label: string, press: Press, busy = label, about = ''): Html {
  return html`<button type="button" class="${look}"${about !== '' && html` aria-label="${label} ${about}"`} ${pressable(model, press)}>${isPending(model, press) ? busy : label}</button>`
}

/** An icon that can be pressed; it turns, or fades, until the worker has answered. */
export function iconButton(model: PanelModel, name: IconName, label: string, press: Press): Html {
  return html`<button type="button" class="tool" title="${label}" aria-label="${label}" ${pressable(model, press)}>${icon(name, isPending(model, press) ? 'turning' : '')}</button>`
}

/** Text that opens a pull request where the settings say. */
export function opener(model: PanelModel, pullRequest: string, url: string, content: Part): Html {
  return html`<button type="button" class="open" title="Open pull request" ${pressable(model, { do: 'open', pullRequest, url })}>${content}</button>`
}

/** `count` is null while it is not known. */
export function tab(model: PanelModel, name: Tab, label: string, count: number | string | null): Html {
  return html`<button type="button" class="tab"${model.tab === name && html` aria-current="true"`} ${pressable(model, { do: 'show-tab', tab: name })}>${label}${count !== null && html` <span class="number">${count}</span>`}</button>`
}

export const leaveQueue = (key: string): Press => ({ do: 'request', name: 'queue.remove', input: { pullRequest: key }, subject: key })

/** `held` is the tone of what is in quarantine. */
export function badge(tone: 'good' | 'bad' | 'warn' | 'held' | 'plain', text: string): Html {
  return html`<span class="badge ${tone}">${text}</span>`
}

/** `aside` is what stands at the right: a tool, or a fact about the whole section. */
export function section(id: string, name: IconName, title: string, count: number | null, aside: Part, content: Part): Html {
  return html`<section id="${id}"><div class="section">${icon(name)}<h2 title="${title}">${title}</h2>${count !== null && html`<span class="count">${count}</span>`}<span class="aside">${aside}</span></div>${content}</section>`
}

export function refusalAt({ refusal }: PanelModel, subject: string): Part {
  return refusal?.subject === subject && html`<p class="refusal" role="alert">${refusal.message}</p>`
}

export function notesOf(notes: readonly string[]): Part {
  return notes.map((note) => html`<p class="note">${icon('triangle-alert')}<span>${note}</span></p>`)
}

/** Text in which backquotes mark a command. */
export function withCommands(text: string): Part {
  return text.split('`').map((piece, index) => (index % 2 === 1 ? html`<code>${piece}</code>` : piece))
}

export function busyLine(text: string): Html {
  return html`<p class="row">${icon('loader-circle', 'turning')}<span class="grow">${text}</span></p>`
}

function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.round(minutes / 60)
  return hours < 24 ? `${hours}h` : `${Math.round(hours / 24)}d`
}

/** As Orca writes times. */
export const ago = (at: number, now: number) => (now - at < 60_000 ? 'just now' : `${duration(now - at)} ago`)
/** For how long it has been so. */
export const lasting = (at: number, now: number) => duration(Math.max(now - at, 60_000))
export const ahead = (at: number, now: number) => `~${duration(Math.max(at - now, 60_000))}`

export function ordinal(n: number): string {
  const teen = n % 100 >= 11 && n % 100 <= 13
  return `${n}${teen ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th')}`
}
