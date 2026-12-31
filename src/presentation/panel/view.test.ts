import { assert, test } from 'orca/testing'
import { DEFAULT_SETTINGS, type PluginSettings } from '../../application/settings.ts'
import * as fixtures from '../fixtures.ts'
import type { PullRequestRow, RepositoryView, Snapshot } from '../protocol.ts'
import { CONNECTION, INITIAL, type PanelModel, type Press } from './model.ts'
import { tokenHint } from './connect-view.ts'
import { view } from './view.ts'

const TOKEN = 'mut_test_0000'
const now = fixtures.NOW

const UNESCAPED: Record<string, string> = { '&quot;': '"', '&#39;': "'", '&lt;': '<', '&gt;': '>', '&amp;': '&' }
const plain = (markup: string) => markup.replace(/&\w+;|&#39;/g, (entity) => UNESCAPED[entity] ?? entity)
/** What can be read, each run of text on its own. */
const textsIn = (markup: string) => markup.split(/<[^>]*>/).map((text) => plain(text).replace(/\s+/g, ' ').trim()).filter((text) => text !== '')

function draw(snapshot: Snapshot | null, over: Partial<PanelModel> = {}) {
  const whole = view({ ...INITIAL, snapshot, ...over }, now).markup
  const spoken = /^<p id="spoken"[^>]*>([^<]*)<\/p>/.exec(whole)
  assert.ok(spoken)
  const markup = whole.slice(spoken[0].length).trim()
  const buttons = [...markup.matchAll(/<button type="button" class="(\w+)"([^>]*) data-press="([^"]*)"([^>]*)>([^<]*)</g)].map(([, look, attributes, press, rest, label]) => ({
    look, label: label === '' ? plain(/aria-label="([^"]*)"/.exec(attributes)?.[1] ?? '') : plain(label), press: JSON.parse(plain(press)) as Press, isPending: rest.includes('aria-disabled="true"')
  }))
  return { markup, spoken: plain(spoken[1]), text: textsIn(markup).join(' | '), buttons, labels: buttons.filter(({ look }) => look !== 'open' && look !== 'tab').map(({ label }) => label) }
}
const drawView = (repository: RepositoryView, over?: Partial<PanelModel>) => draw(fixtures.connectedTo(repository), over)
const count = (text: string, part: string) => text.split(part).length - 1
const icons = (markup: string) => [...markup.matchAll(/<svg class="icon (\w*)/g)].map(([, look]) => look)

test('until the worker answers it says that it is loading; when it does not, it can be asked again', () => {
  assert.equal(draw(null).text, 'Loading')
  assert.deepEqual(draw(null, { unreachable: true }).labels, ['Try again'])
})

// Connecting

test('not connected offers the CLI first, and the token field only when asked for', () => {
  const home = draw(fixtures.disconnected)
  assert.deepEqual(home.labels, ['Connect with Mergify CLI', 'Paste a token'])
  assert.ok(!home.markup.includes('<input'))
  const pasting = draw(fixtures.disconnected, { pasting: true })
  assert.deepEqual(pasting.labels, ['Connect with Mergify CLI'])
  assert.match(pasting.markup, /<label for="token">[\s\S]*<input id="token" type="password"/)
})

test('why Mergify disconnected is said once', () => {
  assert.equal(count(draw(fixtures.rejected).text, 'Mergify rejected the token.'), 1)
})

test('the token field answers what is typed as it is typed', () => {
  const states = (draft: string) => [tokenHint(draft).isWrong, tokenHint(draft).isReady]
  for (const draft of ['', 'm', 'mut_']) assert.deepEqual(states(draft), [false, false])
  for (const draft of ['ghp_x', 'mut_a b']) assert.deepEqual(states(draft), [true, false])
  assert.deepEqual(states(` ${TOKEN}\n`), [false, true])
  const submit = (draft: string) => /<button type="submit"[^>]*>/.exec(draw(fixtures.disconnected, { pasting: true, draft }).markup)?.[0]
  assert.deepEqual([submit('mut_'), submit(TOKEN)].map((tag) => tag?.includes(' disabled')), [true, false])
})

test('the token is never drawn', () => {
  for (const snapshot of [fixtures.disconnected, fixtures.connecting({ means: 'token', step: 'account', failure: null }), fixtures.empty]) {
    assert.ok(!draw(snapshot, { pasting: true, draft: TOKEN }).markup.includes(TOKEN))
  }
})

test('connecting shows each step as it is reached', () => {
  const steps = (markup: string) => [...markup.matchAll(/class="row step (\w+)"/g)].map(([, state]) => state)
  const reading = draw(fixtures.connecting({ means: 'cli', step: 'credential', failure: null }))
  assert.deepEqual([steps(reading.markup), reading.labels], [['busy', 'todo', 'todo'], ['Cancel']])
  assert.deepEqual(steps(draw(fixtures.connecting({ means: 'cli', step: 'account', failure: null })).markup), ['done', 'busy', 'todo'])
  const scanning = draw(fixtures.scanning)
  assert.deepEqual(steps(scanning.markup), ['done', 'busy'])
  assert.equal(count(scanning.text, 'octo-dev'), 1)
})

test('a connection that stopped says why at that step, with what to do about it', () => {
  const failure = { title: 'The mergify CLI is not logged in.', remedy: 'Run `mergify auth login` in a terminal, then try again.', canRetry: true }
  const cli = draw(fixtures.connecting({ means: 'cli', step: 'credential', failure }))
  assert.match(cli.markup, /class="row step failed">[\s\S]*not logged in\.[\s\S]*<code>mergify auth login<\/code>/)
  assert.deepEqual(cli.labels, ['Back', 'Try again', 'Paste a token'])
  assert.ok(!cli.text.includes('Connecting'))
  const token = draw(fixtures.connecting({ means: 'token', step: 'account', failure: { ...failure, canRetry: false } }))
  assert.deepEqual(token.buttons.map(({ label, look }) => [label, look]), [['Back', 'quiet'], ['Use another token', 'primary']])
})

// The user's pull requests

const card = (over: Partial<PullRequestRow>, line = fixtures.emptyView.line) =>
  drawView({ ...fixtures.emptyView, line, pullRequests: [fixtures.own(412, 'Evict cache entries by age', { isFocused: true, ...over })] })
const action = (over: Partial<PullRequestRow>) => card(over).buttons.filter(({ look, label }) => look !== 'open' && label.includes('merge queue')).map(({ look, label }) => [look, label])

test("the focused workspace's pull request comes first, with its title, state, checks and the one thing to do", () => {
  const { text } = draw(fixtures.ready)
  assert.match(text, /^api \| Queue \| 0 \| Flaky tests \| 3 \| #418 \| Ready \| Drop the unused queue settings \| Updated 10m ago \| Add to merge queue \| 22 passing \| Merge queue \|/)
})

test('what can be done follows its state', () => {
  assert.deepEqual([action({}), action({ readiness: null })], [[['merge', 'Add to merge queue']], [['merge', 'Add to merge queue']]])
  assert.deepEqual(card({ readiness: 'waiting' }).buttons.find(({ label }) => label === 'Queue when ready')?.look, 'secondary')
  assert.deepEqual(action({ kind: 'queued', progress: { position: 2, checks: null, estimatedMergeAt: null } }), [['secondary', 'Leave merge queue']])
  assert.deepEqual(action({ kind: 'left' }), [['merge', 'Add back to merge queue']])
  assert.deepEqual([action({ kind: 'draft' }), action({ kind: 'requested' })], [[], []])
})

test('its state is said in words, with its place when it is queued', () => {
  const said = (over: Partial<PullRequestRow>) => card(over).text
  for (const [position, words] of [[1, '1st'], [2, '2nd'], [3, '3rd'], [11, '11th'], [12, '12th'], [13, '13th'], [21, '21st']] as const) {
    assert.ok(said({ kind: 'queued', progress: { position, checks: null, estimatedMergeAt: null } }).includes(`${words} in queue`))
  }
  assert.ok(said({ kind: 'draft' }).includes('Draft') && said({ kind: 'requested' }).includes('Joins when ready'))
  assert.ok(said({}).includes('Ready') && said({ readiness: 'waiting' }).includes('Waiting for conditions') && said({ readiness: null }).includes('Not queued'))
})

test('what is not known of it is left out: the branch stands in for a title', () => {
  const { text } = card({ title: '', updatedAt: null, checks: null })
  assert.ok(text.includes('feat/task-412') && !text.includes('Updated') && !text.includes('passing'))
  assert.ok(!card({ checks: { passed: 0, failed: 0, running: 0 } }).markup.includes('class="tally"'))
  assert.ok(card({ checks: { passed: 1, failed: 2, running: 3 } }).text.includes('1 passing | 2 failing | 3 running'))
})

test('the others that are not queued have rows of their own; those that are stand in the line only', () => {
  const { text, buttons } = draw(fixtures.queued)
  assert.match(text, /Your other pull requests \| 1 \| #418 \| Drop the unused queue settings \| Queue/)
  assert.equal(count(text, 'Export reports as CSV'), 1)
  assert.ok(buttons.some(({ label, press }) => label === 'Take #415 out of the merge queue' && 'name' in press && press.name === 'queue.remove'))
  assert.match(draw(fixtures.ready).text, /#421 \| Paginate the export \| Checks failed \| Queue when ready \| #422 \| Try the new parser \| Draft/)
})

test('the open pull requests of others stand below those of the user, without those in the line', () => {
  const others = [fixtures.own(430, 'Bump the linter', { readiness: 'waiting' }), fixtures.own(414, 'Show who invited a member', { kind: 'queued' })]
  const { text, buttons } = drawView({ ...fixtures.queuedView, others })
  assert.match(text, /Your other pull requests \| 1 \| #418 .* Pull requests from others \| 1 \| #430 \| Bump the linter \| Queue when ready \| Recently merged/)
  assert.equal(count(text, 'Show who invited a member'), 1)
  assert.ok(buttons.some(({ press }) => 'name' in press && press.name === 'queue.add' && press.input.pullRequest === 'acme/api#430'))
  assert.ok(!draw(fixtures.queued).text.includes('from others'))
})

// The line

test('the whole queue is shown in order, whoever is in it, by batch with the progress of its checks', () => {
  const { text, markup } = draw(fixtures.queued)
  assert.match(text, /Merge queue \| into main \| Batch of 2, testing \| #412 \| This pull request \| ~12m \| #414 \| Show who invited a member \| mona \| ~12m \| 45 of 67 checks \| #416 .* hubot \| ~31m \| 3 of 67 checks, 1 failed \| #415 \| Export reports as CSV \| You/)
  assert.equal(count(markup, 'class="batch"'), 3)
  assert.ok(markup.includes('--share:0.672'))
  assert.equal(count(markup, 'class="fill bad"'), 1)
})

test('checks that have not started, and an estimate that has passed, do not mislead', () => {
  const one = (total: number) => drawView({ ...fixtures.emptyView, line: [fixtures.place(1, 414, 'x', { estimatedMergeAt: now - 1 })], batches: [fixtures.batch([414], { checks: { passed: 0, total, failed: 0 } })] })
  assert.ok(one(0).text.includes('Starting checks') && one(5).markup.includes('--share:0.000'))
  assert.ok(one(5).text.includes('~1m'))
})

test('a split batch shows its groups, each with its own state; the checks it failed are over', () => {
  const { text, markup } = draw(fixtures.split)
  assert.match(text, /Batch of 3, finding the failure \| Passed, waiting to merge \| #431 .* 67 of 67 checks \| Group of 2, testing \| #432 .* #433 .* 20 of 67 checks \| Waiting for the batch ahead \| #434/)
  assert.ok(!text.includes('60 of 67') && !markup.includes('fill bad'))
  for (const { title } of fixtures.splitView.line) assert.equal(count(text, title), 1)
})

test('a batch that is filling says how full it is and when it starts; who waits alone has no heading', () => {
  assert.match(draw(fixtures.split).text, /Batch filling, 2 of 5 \| starts within ~4m \| #435 .* #436 .* #437 \| Bump the linter \| hubot$/)
  const late = { ...fixtures.splitView, forming: fixtures.splitView.forming.map((batch) => ({ ...batch, startsBy: now - 1 })) }
  assert.ok(!drawView(late).text.includes('starts within'))
})

test('a batch in a state this panel does not know only says its size', () => {
  const stateOf = (numbers: number[]) => drawView({ ...fixtures.splitView, forming: [], batches: [fixtures.batch(numbers, { stage: 'unknown' })] }).text
  assert.ok(stateOf([431, 432]).includes('Batch of 2 | #431') && stateOf([431]).includes('into main | #431'))
})

test('an empty queue says so once; one not read yet claims nothing; a paused one says why', () => {
  assert.equal(count(draw(fixtures.empty).text, 'Nothing is waiting to merge'), 1)
  const loading = drawView({ ...fixtures.emptyView, placeholder: 'loading', tests: null }).text
  assert.ok(loading.includes('Reading the queue') && !loading.includes('Nothing is') && !loading.includes('| 0'))
  assert.match(drawView({ ...fixtures.emptyView, pause: { reason: 'Release freeze' } }).text, /Merge queue \| Paused \| Release freeze/)
})

// What failed

test('one that left is a card with its reason, its failures opened, and what can be done', () => {
  const { text, buttons, markup } = draw(fixtures.failed)
  assert.match(text, /#409 \| Left queue \| Time out slow logins \| Updated 10m ago \| Checks failed \| Add back to merge queue \| test_login_timeout \| Flaky, high impact \| Fix with agent \| Quarantine \| build \/ lint/)
  assert.deepEqual(buttons.slice(5, 9).map(({ label, look }) => [label, look]), [['Dismiss', 'tool'], ['Add back to merge queue', 'secondary'], ['Fix with agent', 'primary'], ['Quarantine', 'secondary']])
  assert.match(markup, /<details open>[\s\S]*test_login_timeout/)
})

test('its presses name the pull request, the test and the project', () => {
  const inputs = draw(fixtures.failed).buttons.slice(4, 9).map(({ press }) => ('input' in press ? press.input : press))
  assert.deepEqual(inputs, [
    { do: 'open', pullRequest: 'acme/api#409', url: 'https://github.com/acme/api/pull/409' },
    { pullRequest: 'acme/api#409' },
    { pullRequest: 'acme/api#409' },
    { kind: 'test', repository: 'acme/api', testName: 'test_login_timeout', testId: 't-1', projectId: 'p-api' },
    { repository: 'acme/api', testName: 'test_login_timeout' }
  ])
})

const lint = fixtures.left409.failedChecks[0]
const left = (over: Partial<PullRequestRow>) => drawView({ ...fixtures.emptyView, pullRequests: [{ ...fixtures.left409, ...over }] })

test('a check an agent can be sent for offers one; one the reason names is not said again', () => {
  const fixable = left({ tests: [], failedChecks: [{ ...lint, canFix: true }] })
  assert.deepEqual(fixable.buttons.find(({ label }) => label === 'Fix with agent')?.press, {
    do: 'request', name: 'fix.dispatch', input: { kind: 'check', pullRequest: 'acme/api#409', checkName: 'build / lint', projectId: 'p-api' }, subject: lint.key
  })
  const named = left({ tests: [], reason: 'The check build / lint failed' })
  assert.equal(count(named.text, 'build / lint'), 1)
})

test('an agent at work, or one that did not start, is said, with its workspace to open; the name of the test always shows', () => {
  const withFix = (agentStarted: boolean) => left({ tests: [{ ...fixtures.test1, canFix: false, canQuarantine: false, quarantined: true, fix: { workspaceId: 'identity:ws-fix', agentStarted } }] })
  assert.match(withFix(true).text, /test_login_timeout \| Agent working \| Flaky, high impact, quarantined \| Open its workspace \| Clear/)
  assert.ok(withFix(false).text.includes('Agent did not start'))
})

test('two pull requests that failed on one test each have a row of their own, and a refusal shows at one', () => {
  const twice = { ...fixtures.emptyView, pullRequests: [fixtures.left409, { ...fixtures.left409, key: 'acme/api#410', number: 410, isFocused: false, failedChecks: [] }] }
  const { markup, buttons } = drawView(twice)
  const ids = [...markup.matchAll(/ id="([^"]*)"/g)].map(([, id]) => id)
  assert.equal(new Set(ids).size, ids.length)
  const press = buttons.find(({ label }) => label === 'Quarantine')?.press
  assert.ok(press && 'subject' in press)
  assert.equal(count(drawView(twice, { refusal: { subject: press.subject, message: 'No.' } }).markup, 'role="alert"'), 1)
})

// Tests, and what has merged

const onTests = { tab: 'tests' as const }

test('the queue and the tests each have a tab, with how many there are', () => {
  const queue = draw(fixtures.queued)
  assert.match(queue.text, /^api \| Queue \| 4 \| Flaky tests \| 3 \| #412/)
  assert.match(queue.markup, /aria-current="true"[^>]*>Queue/)
  assert.ok(!queue.text.includes('test_invoice_totals'))
  const tests = draw(fixtures.queued, onTests)
  assert.match(tests.markup, /aria-current="true"[^>]*>Flaky tests/)
  assert.match(tests.text, /^api \| Queue \| 4 \| Flaky tests \| 3 \| test_login_timeout \| Agent working .* test_invoice_totals \| Broken/)
  assert.ok(!tests.text.includes('Evict cache entries') && !tests.markup.includes('<details open>'))
  assert.deepEqual(tests.buttons.filter(({ label }) => label.startsWith('Flaky') || label.startsWith('Queue')).map(({ press }) => press), [{ do: 'show-tab', tab: 'queue' }, { do: 'show-tab', tab: 'tests' }])
})

test('a count that is not known is left out, and without a queue there are no tabs', () => {
  assert.match(drawView({ ...fixtures.emptyView, placeholder: 'loading' }).text, /^api \| Queue \| Flaky tests \| Merge queue/)
  for (const tab of ['queue', 'tests'] as const) assert.match(draw(fixtures.noQueue, { tab }).text, /^docs \| This repository has no merge queue/)
})

test('Refresh reads what is on show', () => {
  const pressOf = (over: Partial<PanelModel>) => draw(fixtures.ready, over).buttons.find(({ label }) => label === 'Refresh')?.press
  assert.deepEqual(pressOf(onTests), { do: 'load-tests', repository: 'acme/api' })
  assert.ok(JSON.stringify(pressOf({})).includes('state.refresh'))
})

test('a long list of tests is cut until it is asked for', () => {
  const rows = Array.from({ length: 20 }, (_, n) => ({ ...fixtures.test1, key: `test:${n}`, testName: `test_${n}` }))
  const many = { ...fixtures.emptyView, tests: { isLoaded: true, note: null, rows } }
  assert.ok(drawView(many, onTests).labels.includes('Show all 20') && !drawView(many, onTests).text.includes('test_19'))
  const all = drawView(many, { ...onTests, allTests: true })
  assert.ok(all.text.includes('test_19') && !all.labels.includes('Show all 20'))
})

test('tests that are being read, are none, or cannot be read are said to be so', () => {
  const pending = new Set([JSON.stringify({ do: 'load-tests', repository: 'acme/api' })])
  assert.ok(draw(fixtures.empty, { ...onTests, pending }).text.includes('Reading the test results'))
  assert.ok(draw(fixtures.empty, onTests).text.includes('The test results have not been read'))
  const withTests = (tests: RepositoryView['tests']) => drawView({ ...fixtures.emptyView, tests }, onTests).text
  assert.ok(withTests({ isLoaded: true, note: null, rows: [] }).includes('No flaky or broken tests'))
  assert.equal(count(withTests({ isLoaded: true, note: 'Test Engine is not set up for this repository.', rows: [] }), 'Test Engine is not set up'), 1)
})

test('what has merged is listed with who and when, and one that has just merged is marked', () => {
  assert.match(draw(fixtures.ready).text, /Recently merged \| #408 \| Cache the invoice totals \| octo-dev \| 12m ago \| #404 .* 2h ago \| #401 .* 1d ago$/)
  assert.ok(draw(fixtures.ready, { merged: 408 }).markup.includes('class="fresh"'))
  assert.ok(!draw(fixtures.empty).text.includes('Recently merged'))
})

// All of it

test('without a queue it says so calmly and what is still watched', () => {
  assert.match(draw(fixtures.noQueue).text, /^docs \| This repository has no merge queue\. You will still hear about your pull requests in api and web\.$/)
  assert.ok(draw({ ...fixtures.noQueue, watching: ['a/1', 'a/2', 'a/3', 'a/4'].map((name) => fixtures.watched(name)) } as Snapshot).text.includes('in 4 other repositories.'))
  assert.deepEqual(icons(draw(fixtures.noQueue).markup).filter((look) => look === 'bad' || look === 'warn'), [])
})

test('with no repository in focus it shows how things stand in each, with what can be queued there', () => {
  const { text, buttons } = draw(fixtures.noRepository)
  // In the detail its own view has, then those of the user that are not in the queue; each is there once.
  assert.match(text, /^Mergify \| api \| 4 in queue \| Batch of 2, testing \| #412 \| Evict cache entries by age \| You \| ~12m \| #414 .* 45 of 67 checks \| #416 .* 3 of 67 checks, 1 failed \| #415 .* You \| #409 \| Time out slow logins \| Left queue \| #418 \| Drop the unused queue settings \| Queue \| web \| Queue empty \| No pull requests of yours$/)
  assert.equal(count(text, 'Evict cache entries by age'), 1)
  assert.ok(buttons.some(({ label }) => label === 'Take #412 out of the merge queue'))
  assert.ok(buttons.some(({ label, press }) => label === 'Queue' && 'subject' in press && press.subject === 'acme/api#418'))
  assert.ok(draw({ ...fixtures.noRepository, watching: [] } as Snapshot).text.includes('No merge queue was found for your local repositories'))
})

test('below the repository on show, others with something in their queue are shown in detail; empty ones are not', () => {
  const web = fixtures.watched('acme/web', { pause: { reason: 'Release freeze' }, line: [{ ...fixtures.place(1, 77, 'Redraw the header'), key: 'acme/web#77' }], batches: [fixtures.batch([], { pullRequests: ['acme/web#77'], checks: { passed: 1, total: 4, failed: 0 } })] })
  const snapshot = fixtures.connectedTo(fixtures.readyView, [web, fixtures.watched('acme/ops')])
  assert.match(draw(snapshot).text, /1d ago \| web \| Paused \| 1 in queue \| Release freeze \| #77 \| Redraw the header \| mona \| 1 of 4 checks$/)
  assert.ok(!draw(snapshot, { tab: 'tests' }).text.includes('Redraw the header'))
  assert.match(draw({ ...fixtures.noQueue, watching: [web] } as Snapshot).text, /This repository has no merge queue.* Redraw the header/)
})

test('notes are shown with the repository, and in place of looking for one', () => {
  const notes = ['Mergify is not answering; retrying.']
  assert.equal(count(draw({ ...fixtures.queued, notes } as Snapshot).text, notes[0]), 1)
  const lost = draw({ ...fixtures.scanning, notes } as Snapshot)
  assert.ok(lost.text.includes(notes[0]) && !lost.text.includes('Looking through'))
})

test('a queue that could not be read says so under its note, and does not look as if it were still being read', () => {
  const snapshot = { ...fixtures.connectedTo({ ...fixtures.emptyView, placeholder: 'unreadable', tests: null }), notes: ['This repository is not accessible with this token.'] } as Snapshot
  const { text, markup } = draw(snapshot)
  assert.ok(text.includes('The queue could not be read') && !text.includes('Reading the queue') && !markup.includes('turning'))
})

test('a pending press says what it is doing and cannot be pressed; a tool turns', () => {
  const pressOf = (label: string) => JSON.stringify(draw(fixtures.ready).buttons.find((button) => button.label === label)?.press)
  const adding = draw(fixtures.ready, { pending: new Set([pressOf('Add to merge queue')]) }).buttons.find(({ label }) => label === 'Adding…')
  assert.equal(adding?.isPending, true)
  assert.ok(draw(fixtures.ready, { pending: new Set([pressOf('Refresh')]) }).markup.includes('icon turning'))
})

test('a refusal is shown once, at its subject, or at the top when that has gone', () => {
  const at = (subject: string) => draw(fixtures.ready, { refusal: { subject, message: 'No.' } }).markup
  const row = at('acme/api#421')
  assert.equal(count(row, 'role="alert"'), 1)
  assert.ok(row.indexOf('role="alert"') > row.indexOf('Paginate the export'))
  assert.ok(at('acme/api#1').startsWith('<p class="refusal" role="alert">No.'))
  assert.equal(count(at(CONNECTION), 'role="alert"'), 1)
  assert.equal(count(draw(fixtures.ready, { settingsOpen: true, refusal: { subject: CONNECTION, message: 'No.' } }).markup, 'role="alert"'), 1)
})

test('a refusal is shown once though the pull request stands in the line as well as in its card', () => {
  assert.equal(count(draw(fixtures.queued, { refusal: { subject: 'acme/api#412', message: 'No.' } }).markup, 'role="alert"'), 1)
})

test('neither a title nor a branch can put markup in the page', () => {
  const evil = '<img src=x onerror=alert(1)>'
  assert.ok(!card({ title: evil, reason: evil }, [fixtures.place(1, 9, evil, { author: evil })]).markup.includes('<img'))
  assert.ok(!card({ title: '', branch: evil }).markup.includes('<img'))
})

test('what happens is spoken as it does, without its buttons', () => {
  const failure = { title: 'The mergify CLI is not logged in.', remedy: 'Run `mergify auth login` in a terminal, then try again.', canRetry: true }
  assert.equal(draw(fixtures.connecting({ means: 'cli', step: 'credential', failure: null })).spoken, 'Reading your CLI login')
  assert.equal(draw(fixtures.connecting({ means: 'cli', step: 'account', failure: null })).spoken, 'Checking it with Mergify')
  assert.equal(draw(fixtures.connecting({ means: 'cli', step: 'credential', failure })).spoken, 'The mergify CLI is not logged in. Run mergify auth login in a terminal, then try again.')
  assert.equal(draw(fixtures.scanning).spoken, 'Looking through your repositories')
  assert.equal(draw(fixtures.queued, { merged: 412 }).spoken, '#412 just merged')
  assert.equal(draw(fixtures.queued).spoken, '')
})

const settingsWith = (settings: Partial<PluginSettings>, over: Partial<PanelModel> = {}) =>
  draw({ ...fixtures.empty, settings: { ...DEFAULT_SETTINGS, ...settings } } as Snapshot, { settingsOpen: true, ...over })
const chosen = (markup: string) => [...markup.matchAll(/<option value="([^"]*)" selected>([^<]*)</g)].map(([, value, label]) => [value, label])

test('the settings show what is set, each with a label, and the account to disconnect', () => {
  const { markup, text, labels } = settingsWith({})
  assert.deepEqual(chosen(markup), [['system browser', 'Your default browser'], ['just me', 'Just me'], ['claude', 'Claude'], ['ready for review', 'Ready for review'], ['30', '30 seconds'], ['300', '5 minutes']])
  assert.deepEqual(chosen(settingsWith({ fixPullRequestsAs: 'draft' }).markup)[3], ['draft', 'Draft'])
  for (const [, id] of markup.matchAll(/<select id="([^"]*)"/g)) assert.ok(markup.includes(`<label for="${id}">`))
  assert.deepEqual(labels, ['Back', 'Disconnect'])
  assert.equal(count(text, 'Signed in as octo-dev'), 1)
})

test("choosing Orca's browser says what it needs; an interval set elsewhere is still offered", () => {
  assert.ok(!settingsWith({}).text.includes('signed in to GitHub'))
  assert.ok(settingsWith({ openPullRequestsIn: 'orca browser' }).text.includes("signed in to GitHub in Orca's browser"))
  assert.deepEqual(chosen(settingsWith({ activePollSeconds: 45, idlePollSeconds: 3600 }).markup).slice(4), [['45', '45 seconds'], ['3600', '1 hour']])
})

test('a refused setting says so beside it', () => {
  const { markup } = settingsWith({}, { refusal: { subject: 'setting fixAgent', message: 'Orca did not answer.' } })
  assert.match(markup, /name="fixAgent"[\s\S]*role="alert">Orca did not answer\.<\/p><\/div>\s*<div class="setting"><label for="setting-fixPullRequestsAs"/)
})

test('the pull request that has a card is not told again in the line', () => {
  const { text, buttons } = draw(fixtures.queued)
  assert.equal(count(text, 'Evict cache entries by age'), 1)
  assert.equal(buttons.filter(({ press }) => press.do === 'open' && press.pullRequest === 'acme/api#412').length, 1)
})

test('another repository that could not be read says so, with its queue as it was if there is one', () => {
  const overviewOf = (reading: 'outdated' | 'none', over = {}) => draw({ ...fixtures.noRepository, watching: [fixtures.watched('acme/web', { reading, ...over })] } as Snapshot).text
  assert.match(overviewOf('outdated', { line: [fixtures.place(1, 77, 'Redraw the header')] }), /web \| Outdated \| 1 in queue \| #77/)
  const unread = overviewOf('none')
  assert.ok(unread.includes('Could not be read') && !unread.includes('Queue empty') && !unread.includes('No merge queue'))
})

test('one held as queued that the line does not have is still shown, with its state', () => {
  const gone = fixtures.own(430, 'Trim the logs', { kind: 'queued' })
  assert.match(drawView({ ...fixtures.emptyView, pullRequests: [gone] }).text, /Your other pull requests \| 1 \| #430 \| Trim the logs \| Queued/)
})

test('a request can be taken back', () => {
  const cancel = card({ kind: 'requested' }).buttons.find(({ label }) => label === 'Cancel request')
  assert.deepEqual(cancel?.press, { do: 'request', name: 'queue.remove', input: { pullRequest: 'acme/api#412' }, subject: 'acme/api#412' })
})

test('a failed check whose name is part of another one is not lost behind it', () => {
  const failedChecks = ['build', 'build-docs'].map((name) => ({ ...lint, key: name, name }))
  const { text } = left({ tests: [], failedChecks, reason: 'The check build-docs failed' })
  assert.match(text, /The check build-docs failed \| Add back to merge queue \| build \| Merge queue/)
})

test('what an icon alone shows of a pull request is told as well, and its button names it', () => {
  const failing = drawView({ ...fixtures.emptyView, pullRequests: [fixtures.own(418, 'Drop it', { checks: { passed: 1, failed: 2, running: 0 } })] })
  assert.ok(failing.markup.includes('<span class="spoken">Checks failed</span>') && failing.markup.includes('aria-label="Queue #418"'))
})
