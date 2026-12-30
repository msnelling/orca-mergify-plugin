// The merge queue as a line of batches.
import type { BatchStage } from '../../domain/queue.ts'
import type { BatchRow, FormingRow, QueuePlace, RepositoryView } from '../protocol.ts'
import { type Html, html, type Part } from './html.ts'
import { icon } from './icons.ts'
import type { PanelModel } from './model.ts'
import { ahead, capitalised, iconButton, leaveQueue, opener, refusalAt } from './parts.ts'

export type Shown = { model: PanelModel; now: number }

/** What a batch is doing, in words that follow its size. */
const DOING: Record<BatchStage, string> = {
  preparing: 'getting ready',
  testing: 'testing',
  splitting: 'finding the failure',
  passed: 'passed, waiting to merge',
  failed: 'failed',
  merged: 'merged',
  behind: 'waiting for the batch ahead',
  'needs-later': 'waiting for a later batch',
  retesting: 'to be tested again',
  scheduled: 'passed, waiting for its schedule',
  'needs-slot': 'waiting for a free CI slot',
  frozen: 'passed, merges are frozen',
  unknown: ''
}

function stateIcon(batch: BatchRow | null): Html {
  if (batch === null) return icon('clock', 'faint')
  const { stage, checks } = batch
  if (stage === 'failed' || (checks.failed > 0 && stage !== 'splitting')) return icon('circle-x', 'bad')
  if (stage === 'passed' || stage === 'merged' || stage === 'scheduled' || stage === 'frozen') return icon('circle-check', 'good')
  return stage === 'testing' || stage === 'preparing' ? icon('loader-circle', 'turning warn') : icon('clock', 'warn')
}

/** The focused pull request has a card above, which names it and takes its presses. */
function placeRow({ model, now }: Shown, place: QueuePlace, batch: BatchRow | null, focused: string | null): Html {
  const { key, number, title, url, author, isOwn, estimatedMergeAt } = place
  const eta = estimatedMergeAt !== null && html`<span class="fact time" title="Expected to merge">${ahead(estimatedMergeAt, now)}</span>`
  if (key === focused) return html`<li class="own" id="line ${key}"><div class="row">${stateIcon(batch)}<span class="grow name"><i>#${number}</i> This pull request</span>${eta}</div></li>`
  return html`<li class="${isOwn ? 'own' : ''}" id="line ${key}"><div class="row">${stateIcon(batch)}
    ${opener(model, key, url, html`<i>#${number}</i> ${title}`)}
    ${(isOwn || author !== '') && html`<span class="fact author">${isOwn ? 'You' : author}</span>`}${eta}
    ${isOwn && iconButton(model, 'x', `Take #${number} out of the merge queue`, leaveQueue(key))}</div>${refusalAt(model, key)}</li>`
}

function heading(text: string, aside: Part = null): Html {
  return html`<p class="stage"><span class="grow">${text}</span>${aside}</p>`
}

/** Null for a lone pull request under test, whose progress says it all. */
function batchHeading(what: 'Batch' | 'Group', { stage, pullRequests }: BatchRow): Html | null {
  const size = pullRequests.length
  const doing = DOING[stage]
  if (size === 1 && (doing === '' || (what === 'Batch' && stage === 'testing'))) return null
  return heading(size === 1 ? capitalised(doing) : `${what} of ${size}${doing === '' ? '' : `, ${doing}`}`)
}

function progress({ stage, checks }: BatchRow): Part {
  const { passed, total, failed } = checks
  if (total === 0) return stage === 'testing' && html`<p class="progress"><span class="fact">Starting checks</span></p>`
  return html`<div class="progress"><span class="bar"><span class="${failed > 0 ? 'fill bad' : 'fill'}" style="--share:${Math.min(1, passed / total).toFixed(3)}"></span></span><span class="fact">${passed} of ${total} checks${failed > 0 && `, ${failed} failed`}</span></div>`
}

/** The rows of these pull requests, in the order of the line. */
type RowsOf = (keys: readonly string[], batch: BatchRow | null) => Html

/** Once it is split, what counts is how its parts do: the checks it failed are over. */
function batchBody(rowsOf: RowsOf, batch: BatchRow): Html {
  const { parts, pullRequests } = batch
  if (parts.length === 0) return html`${rowsOf(pullRequests, batch)}${progress(batch)}`
  const inParts = new Set(parts.flatMap((part) => part.pullRequests))
  const rest = pullRequests.filter((key) => !inParts.has(key))
  return html`${rest.length > 0 && rowsOf(rest, batch)}<ul class="parts">${parts.map((part) => html`<li>${batchHeading('Group', part)}${batchBody(rowsOf, part)}</li>`)}</ul>`
}

function formingHeading({ pullRequests, target, startsBy }: FormingRow, now: number): Html {
  return heading(`Batch filling, ${pullRequests.length} of ${target}`, startsBy !== null && startsBy > now && html`<span class="fact">starts within ${ahead(startsBy, now)}</span>`)
}

/** The batches in the order they merge, then those that are filling, then who waits by itself. */
export function queueLine(shown: Shown, { line, batches, forming }: Pick<RepositoryView, 'line' | 'batches' | 'forming'>, focused: string | null): Html {
  const rowsOf: RowsOf = (keys, batch) => html`<ul class="mates">${line.filter(({ key }) => keys.includes(key)).map((place) => placeRow(shown, place, batch, focused))}</ul>`
  const grouped = new Set([...batches, ...forming].flatMap(({ pullRequests }) => pullRequests))
  const alone = line.filter(({ key }) => !grouped.has(key))
  return html`<ul>
    ${batches.map((batch) => html`<li class="batch">${batchHeading('Batch', batch)}${batchBody(rowsOf, batch)}</li>`)}
    ${forming.map((batch) => html`<li class="batch">${formingHeading(batch, shown.now)}${rowsOf(batch.pullRequests, null)}</li>`)}
    ${alone.map(({ key }) => html`<li class="batch">${rowsOf([key], null)}</li>`)}
  </ul>`
}
