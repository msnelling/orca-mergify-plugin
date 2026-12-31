// Draws the panel for its tests, and reads what is on it.
import { assert } from 'orca/testing'
import * as fixtures from '../fixtures.ts'
import type { RepositoryView, Snapshot } from '../protocol.ts'
import { INITIAL, type PanelModel, type Press } from './model.ts'
import { view } from './view.ts'

const UNESCAPED: Record<string, string> = { '&quot;': '"', '&#39;': "'", '&lt;': '<', '&gt;': '>', '&amp;': '&' }
export const plain = (markup: string) => markup.replace(/&\w+;|&#39;/g, (entity) => UNESCAPED[entity] ?? entity)
/** What can be read, each run of text on its own. */
export const textsIn = (markup: string) => markup.split(/<[^>]*>/).map((text) => plain(text).replace(/\s+/g, ' ').trim()).filter((text) => text !== '')

export function draw(snapshot: Snapshot | null, over: Partial<PanelModel> = {}) {
  const whole = view({ ...INITIAL, snapshot, ...over }, fixtures.NOW).markup
  const spoken = /^<p id="spoken"[^>]*>([^<]*)<\/p>/.exec(whole)
  assert.ok(spoken)
  const markup = whole.slice(spoken[0].length).trim()
  const buttons = [...markup.matchAll(/<button type="button" class="(\w+)"([^>]*) data-press="([^"]*)"([^>]*)>([^<]*)</g)].map(([, look, attributes, press, rest, label]) => ({
    look, label: label === '' ? plain(/aria-label="([^"]*)"/.exec(attributes)?.[1] ?? '') : plain(label), press: JSON.parse(plain(press)) as Press, isPending: rest.includes('aria-disabled="true"')
  }))
  return { markup, spoken: plain(spoken[1]), text: textsIn(markup).join(' | '), buttons, labels: buttons.filter(({ look }) => look !== 'open' && look !== 'tab').map(({ label }) => label) }
}
export const drawView = (repository: RepositoryView, over?: Partial<PanelModel>) => draw(fixtures.connectedTo(repository), over)
export const count = (text: string, part: string) => text.split(part).length - 1
export const icons = (markup: string) => [...markup.matchAll(/<svg class="icon (\w*)/g)].map(([, look]) => look)
