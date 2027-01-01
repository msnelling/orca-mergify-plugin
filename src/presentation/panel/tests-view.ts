// The tests of the repository on show: how many there are of each kind, and what is known of each.
import { rateText } from '../../domain/test-facts.ts'
import type { Health } from '../../domain/test-health.ts'
import { isIn, type TestFilter } from '../../domain/tracked-test.ts'
import type { FactsRow, Figure, FixRequest, QuarantineRow, TestFigures, TestsSection, TrackedTestRow } from '../protocol.ts'
import { agentBadge, attemptLine, fixControls, quarantineButton } from './fix-view.ts'
import { type Html, html, type Part } from './html.ts'
import { type IconName, icon } from './icons.ts'
import { type PanelModel, type Press, type RequestPress, TESTS } from './model.ts'
import { ago, badge, busyLine, button, capitalised, isPending, lasting, notesOf, opener, pressable, refusalAt } from './parts.ts'

/** More tests than this are shown only when asked for. */
const TESTS_AT_FIRST = 15
/** More places than this are counted instead. */
const PLACES_NAMED = 2

const numbers = new Intl.NumberFormat('en-GB')
const days = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' })

export const loadTests = (repository: string): Press => ({ do: 'load-tests', repository })

// The figures, which are the filter

const figureText = ({ count, isMore }: Figure) => `${numbers.format(count)}${isMore ? '+' : ''}`

/** For the tab: the broken and the flaky ones together. Null while it is not known. */
export function unhealthyCount({ figures }: TestsSection): string | null {
  if (figures === null) return null
  const { broken, flaky } = figures
  return figureText({ count: broken.count + flaky.count, isMore: broken.isMore || flaky.isMore })
}

function figureContent(kind: TestFilter | 'healthy', figure: Figure): Html {
  return html`<span class="number ${figure.count === 0 ? 'none' : kind}">${figureText(figure)}</span><span class="fine">${capitalised(kind)}</span>`
}

function figureItem(model: PanelModel, kind: TestFilter, figure: Figure | null, active: TestFilter | null): Part {
  if (figure === null) return null
  if (figure.count === 0) return html`<div class="figure">${figureContent(kind, figure)}</div>`
  return html`<button type="button" class="figure" aria-pressed="${kind === active ? 'true' : 'false'}" ${pressable(model, { do: 'filter-tests', filter: kind })}>${figureContent(kind, figure)}</button>`
}

function figureBar(model: PanelModel, figures: TestFigures, active: TestFilter | null): Html {
  const { healthy } = figures
  return html`<div class="figures" role="group" aria-label="Filter the tests">${(['broken', 'flaky', 'quarantined', 'dormant'] as const).map((kind) => figureItem(model, kind, figures[kind], active))}
    ${healthy !== null && html`<div class="figure">${figureContent('healthy', { count: healthy, isMore: false })}</div>`}</div>`
}

/** The figure that was pressed, unless nothing is left of it. */
function activeFilter({ testFilter }: PanelModel, figures: TestFigures | null): TestFilter | null {
  return testFilter !== null && (figures?.[testFilter]?.count ?? 0) > 0 ? testFilter : null
}

// A test by itself

const HEALTH_ICON: Record<Health, [IconName, string]> = {
  broken: ['circle-x', 'bad'],
  flaky: ['triangle-alert', 'warn'],
  dormant: ['clock', 'faint'],
  healthy: ['circle-check', 'good']
}

/** Of a healthy one its badge says so, and Mergify does not tell since when. */
function healthText({ health, since }: TrackedTestRow, now: number): string | null {
  if (health === 'healthy') return null
  if (health === null) return 'no recent runs'
  if (since === null) return health
  return health === 'dormant' ? `last ran ${ago(since, now)}` : `${health} for ${lasting(since, now)}`
}

/** What was done about it last, else how much it matters. */
function standing({ fix, health, state, impact }: TrackedTestRow, active: TestFilter | null): Part {
  if (fix) return agentBadge(fix)
  if (health === 'healthy') return badge('good', 'Healthy again')
  if (state === 'partly-quarantined') return badge('held', 'Partly quarantined')
  if (state === 'quarantined' && active !== 'quarantined') return badge('held', 'Quarantined')
  if (state === 'skipped') return badge('plain', 'Skipped')
  return impact !== null && html`<span class="fact">${capitalised(impact)} impact</span>`
}

/** `isNamed` when nothing else in the row says that it is in quarantine. */
function quarantineLine({ byHand, at, reason, endsWhenHealthy, covers }: QuarantineRow, isNamed: boolean, now: number): Html {
  const who = byHand ? 'by hand' : 'by Mergify'
  const why = reason === '' ? '' : `: "${reason}"`
  const end = endsWhenHealthy ? 'Ends when the test is healthy.' : 'Stays until lifted.'
  return html`<p class="quiet">${isNamed ? capitalised(who) : `Quarantined ${who}`}, ${ago(at, now)}${why}. ${end}${covers !== null && ` Covers ${covers}.`}</p>`
}

function failsText({ failureRate, lastFailureAt }: FactsRow, now: number): string | null {
  const last = lastFailureAt === null ? null : `last ${ago(lastFailureAt, now)}`
  if (failureRate === null) return last && capitalised(last)
  return `${rateText(failureRate)} of runs${last === null ? '' : `, ${last}`}`
}

function placesText(places: readonly string[]): string {
  const more = places.length - PLACES_NAMED
  return `${places.slice(0, PLACES_NAMED).join('; ')}${more > 0 ? ` and ${more} more` : ''}`
}

const fact = (label: string, value: Part): Part => value !== null && value !== '' && html`<dt>${label}</dt><dd>${value}</dd>`

function factList(model: PanelModel, { group, places }: TrackedTestRow, facts: FactsRow | null, now: number): Html {
  const since = facts?.since
  const passedAt = facts?.lastSuccessAt ?? null
  return html`<dl>${fact('Fails', facts && failsText(facts, now))}${fact('Last passed', passedAt === null ? null : ago(passedAt, now))}${fact('Since', since ? opener(model, since.key, since.url, html`<i>#${since.number}</i> ${since.title}`) : null)}
    ${fact('In', group)}${fact('Runs in', placesText(places))}</dl>`
}

/** Its health over time, to scale. */
function historyStrip({ changes }: FactsRow, now: number): Part {
  const from = changes[0]?.at ?? now
  const span = now - from
  if (span <= 0) return null
  const parts = changes.map(({ at, health }, index) => ({ health, at, share: Math.max(0, (changes[index + 1]?.at ?? now) - at) / span }))
  const said = capitalised(parts.map(({ health, at }) => `${health} from ${days.format(at)}`).join(', '))
  return html`<div><p class="spoken">${said}</p><div class="history" title="${said}">${parts.map(({ health, share }) => html`<span class="${health}" style="--share:${share.toFixed(3)}"></span>`)}</div>
    <p class="ends fine"><span>${days.format(from)}</span><span>today</span></p></div>`
}

function failureBox({ failure, otherFailures }: FactsRow): Part {
  if (failure === null) return null
  const { type, message, count } = failure
  return html`<div class="failure"><p><strong>${type}</strong><span class="fine">${count === 1 ? 'once' : `${numbers.format(count)} times`}</span></p><pre>${message}</pre></div>
    ${otherFailures > 0 && html`<p class="fine">and ${otherFailures} other ${otherFailures === 1 ? 'error' : 'errors'}</p>`}`
}

function readDetails({ repository, testId }: TrackedTestRow, subject: string): RequestPress {
  return { do: 'request', name: 'test.read', input: { repository, testId }, subject }
}

/** What has to be asked for, as it is when the row is opened. */
function details(model: PanelModel, { facts }: TrackedTestRow, reading: RequestPress, now: number): Part {
  if (facts === 'unreadable') return html`<p class="quiet">The details could not be read.</p><div class="choices">${button(model, 'secondary', 'Try again', reading, 'Reading…')}</div>`
  if (facts === null) return isPending(model, reading) ? busyLine('Reading the details') : html`<div class="choices">${button(model, 'secondary', 'Read the details', reading)}</div>`
  return html`${historyStrip(facts, now)}${failureBox(facts)}`
}

function testRow(model: PanelModel, row: TrackedTestRow, active: TestFilter | null, now: number): Html {
  const { key, repository, testName, testId, shortName, file, health, state, quarantines, canQuarantine, canLift, canFix, fix, facts } = row
  const subject = `${TESTS} ${key}`
  const reading = readDetails(row, subject)
  // The worker chooses the project.
  const request: FixRequest = { kind: 'test', repository, testName, testId, projectId: null }
  const controls: Part[] = [
    fixControls(model, { key, subject, canFix, fix, request }),
    canQuarantine && quarantineButton(model, repository, testName, subject),
    canLift && button(model, 'secondary', 'Lift quarantine', { do: 'request', name: 'test.lift', input: { repository, testId }, subject }, 'Lifting…')
  ]
  const about = [file, healthText(row, now)].filter((part) => part !== null).join(', ')
  const isNamed = active === 'quarantined' || (fix === null && state !== 'active')
  return html`<li id="${subject}"><details${facts === null && html` data-opens="${JSON.stringify(reading)}"`}>
    <summary class="row test">${icon(...HEALTH_ICON[health ?? 'dormant'])}<span class="grow"><span class="name" title="${testName}">${shortName}</span>${about !== '' && html`<span class="name fine">${file === null ? capitalised(about) : about}</span>`}</span>
      ${standing(row, active)}${icon('chevron-right', 'chevron')}</summary>
    <div class="details">${fix && attemptLine(model, fix, now)}${quarantines.map((quarantine) => quarantineLine(quarantine, isNamed, now))}${factList(model, row, facts === 'unreadable' ? null : facts, now)}${details(model, row, reading, now)}
      ${controls.some(Boolean) && html`<div class="choices">${controls}</div>`}</div></details>${refusalAt(model, subject)}</li>`
}

// The screen

function testList(model: PanelModel, rows: readonly TrackedTestRow[], active: TestFilter | null, now: number): Html {
  const listed = rows.filter((row) => isIn(row, active))
  if (listed.length === 0) return html`<p class="block quiet">No flaky or broken tests.</p>`
  const shown = model.allTests ? listed : listed.slice(0, TESTS_AT_FIRST)
  return html`<ul>${shown.map((row) => testRow(model, row, active, now))}</ul>
    ${shown.length < listed.length && html`<div class="actions">${button(model, 'quiet', `Show all ${listed.length}`, { do: 'all-tests' })}</div>`}`
}

export function testsScreen(model: PanelModel, repository: string, { isLoaded, note, figures, rows }: TestsSection, now: number): Html {
  const isLoading = isPending(model, loadTests(repository))
  const content = (): Part => {
    if (figures !== null) {
      const active = activeFilter(model, figures)
      return html`${note !== null && notesOf([note])}${figureBar(model, figures, active)}${testList(model, rows, active, now)}`
    }
    if (!isLoaded && isLoading) return busyLine('Reading the test results')
    return html`<p class="block quiet">${note ?? 'The test results have not been read.'}</p>`
  }
  return html`${refusalAt(model, TESTS)}${content()}`
}
