import { assert, test } from 'orca/testing'
import { DEFAULT_SETTINGS, type PluginSettings } from '../../application/settings.ts'
import * as fixtures from '../fixtures.ts'
import type { QueueRow, RepositoryView, Snapshot } from '../protocol.ts'
import { CONNECTION, INITIAL, type PanelModel, type Press } from './model.ts'
import { tokenHint, view } from './view.ts'

const TOKEN = 'mut_test_0000'
/** Twelve minutes before the first pull request of the fixtures is to merge. */
const now = 1_798_625_520_000 - 12 * 60_000

const UNESCAPED: Record<string, string> = { '&quot;': '"', '&#39;': "'", '&lt;': '<', '&gt;': '>', '&amp;': '&' }
const plain = (markup: string) => markup.replace(/&\w+;|&#39;/g, (entity) => UNESCAPED[entity] ?? entity)
/** What can be read, each run of text on its own. */
const textsIn = (markup: string) => markup.split(/<[^>]*>/).map((text) => plain(text).replace(/\s+/g, ' ').trim()).filter((text) => text !== '')

function draw(snapshot: Snapshot | null, over: Partial<PanelModel> = {}) {
  const whole = view({ ...INITIAL, snapshot, ...over }, now).markup
  const spoken = /^<p id="spoken"[^>]*>([^<]*)<\/p>/.exec(whole)
  assert.ok(spoken)
  const markup = whole.slice(spoken[0].length).trim()
  const buttons = [...markup.matchAll(/<button type="button" class="(\w+)" data-press="([^"]*)"([^>]*)>([^<]*)</g)].map(([, look, press, rest, label]) => ({
    look, label, press: JSON.parse(plain(press)) as Press, isPending: rest.includes('aria-disabled="true"')
  }))
  const links = [...markup.matchAll(/<button type="button" class="name"[^>]* data-press="([^"]*)"/g)].map(([, press]) => JSON.parse(plain(press)) as Press)
  return { links, markup, spoken: plain(spoken[1]), text: textsIn(markup).join(' | '), buttons, labels: buttons.map(({ label }) => label) }
}
const drawView = (repository: RepositoryView, over?: Partial<PanelModel>) => draw(fixtures.connectedTo(repository), over)
const [first, second] = fixtures.queuedView.queue
const [left] = fixtures.failedView.queue.slice(-1)
const count = (text: string, part: string) => text.split(part).length - 1

test('until the worker answers it says that it is loading; when it does not, it can be asked again', () => {
  assert.equal(draw(null).text, 'Loading')
  assert.deepEqual(draw(null, { unreachable: true }).labels, ['Try again'])
})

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
  const stops = (markup: string) => [...markup.matchAll(/class="stop (\w+)"/g)].map(([, state]) => state)
  const reading = draw(fixtures.connecting({ means: 'cli', step: 'credential', failure: null }))
  assert.deepEqual([stops(reading.markup), reading.labels], [['busy', 'todo', 'todo'], ['Cancel']])
  const checking = draw(fixtures.connecting({ means: 'cli', step: 'account', failure: null }))
  assert.deepEqual(stops(checking.markup), ['done', 'busy', 'todo'])
  const scanning = draw(fixtures.scanning)
  assert.deepEqual(stops(scanning.markup), ['done', 'busy'])
  assert.equal(count(scanning.text, 'octo-dev'), 1)
})

test('a connection that stopped says why at that step, with what to do about it', () => {
  const failure = { title: 'The mergify CLI is not logged in.', remedy: 'Run `mergify auth login` in a terminal, then try again.', canRetry: true }
  const cli = draw(fixtures.connecting({ means: 'cli', step: 'credential', failure }))
  assert.match(cli.markup, /<li class="stop failed">[\s\S]*not logged in\.[\s\S]*<code>mergify auth login<\/code>/)
  assert.deepEqual(cli.labels, ['Try again', 'Paste a token', 'Back'])
  assert.ok(!cli.text.includes('Connecting'))
  const token = draw(fixtures.connecting({ means: 'token', step: 'account', failure: { ...failure, canRetry: false } }))
  assert.deepEqual(token.buttons.map(({ label, look }) => [label, look]), [['Use another token', 'primary'], ['Back', 'quiet']])
})

test('the lane runs from the default branch through the queue, with the others marked, to what is ready', () => {
  const { text } = draw(fixtures.queued)
  assert.equal(
    text,
    'api | 2 of yours in the queue | main | 45 of 67 | checks passed | Merges in about 12 min | #412 | fix/cache-eviction | First in line | Leave queue' +
      ' | 2 other pull requests | #415 | feat/export-csv | 4th in line | Leave queue | #418 | chore/bump-deps | Not queued | Queue' +
      ' | Flaky and broken tests | Show | Signed in as octo-dev | Settings'
  )
  assert.ok(draw(fixtures.queued).markup.includes('--share:0.672'))
})

test('further back, a pull request tells its checks itself and the others are counted from the branch', () => {
  const { text, markup } = drawView({ ...fixtures.queuedView, defaultBranch: '', ready: [], queue: [{ ...second, progress: { position: 2, checks: { passed: 3, total: 9 }, estimatedMergeAt: null } }] })
  assert.match(text, /Default branch \| 1 other pull request \| #415 \| feat\/export-csv \| 2nd in line, 3 of 9 checks passed/)
  assert.ok(!markup.includes('class="stretch"'))
})

test('first in line without checks yet waits for them; an estimate that has passed is left out', () => {
  const waiting = (checks: { passed: number; total: number } | null) => drawView({ ...fixtures.queuedView, queue: [{ ...first, progress: { position: 1, checks, estimatedMergeAt: now - 1 } }] })
  for (const checks of [null, { passed: 0, total: 0 }]) {
    const { text, markup } = waiting(checks)
    assert.ok(text.includes('Waiting for its checks to start') && markup.includes('--share:0.000') && !text.includes('Merges in'))
  }
})

test('positions are ordinals, and long waits have hours', () => {
  const said = (position: number, minutes = 1) => drawView({ ...fixtures.queuedView, ready: [], queue: [{ ...first, progress: { position, checks: null, estimatedMergeAt: now + minutes * 60_000 } }] }).text
  for (const [position, words] of [[2, '2nd'], [3, '3rd'], [11, '11th'], [12, '12th'], [13, '13th'], [21, '21st'], [22, '22nd']] as const) assert.ok(said(position).includes(`${words} in line`))
  assert.ok(said(1, 60).includes('about 1 h |') && said(1, 95).includes('about 1 h 35 min'))
})

test('a requested pull request is joining, and offers nothing yet', () => {
  const { text, labels } = drawView({ ...fixtures.queuedView, ready: [], queue: [{ ...first, kind: 'requested', progress: null }] })
  assert.ok(text.includes('Joining the queue') && !labels.includes('Leave queue'))
})

test('a merge is marked on the default branch, also when it leaves the lane empty', () => {
  const { markup, text } = drawView(fixtures.emptyView, { merged: 412 })
  assert.ok(markup.includes('class="dot hit"') && text.includes('main | #412 just merged') && !text.includes('Nothing is queued'))
})

test('a departure stands above the lane with its reason, its failures and what can be done', () => {
  const { text, buttons, markup } = draw(fixtures.failed)
  assert.ok(text.indexOf('fix/login-timeout') < text.indexOf('main'))
  assert.match(text, /#409 \| fix\/login-timeout \| Left the queue\. Checks failed \| Failed: build \/ lint \| test_login_timeout \| Flaky \| , high impact/)
  const inDeparture = buttons.slice(0, 4)
  assert.deepEqual(inDeparture.map(({ label, look }) => [label, look]), [
    ['Fix with agent', 'primary'], ['Quarantine', 'secondary'], ['Requeue', 'secondary'], ['Dismiss', 'quiet']
  ])
  assert.ok(markup.includes('Other flaky and broken tests'))
})

test('its presses name the pull request, the test and the project', () => {
  const presses = draw(fixtures.failed).buttons.slice(0, 4).map(({ press }) => press)
  assert.deepEqual(presses.map((press) => ('input' in press ? press.input : press)), [
    { kind: 'test', repository: 'acme/api', testName: 'test_login_timeout', testId: 't-1', projectId: 'p-api' },
    { repository: 'acme/api', testName: 'test_login_timeout' },
    { pullRequest: 'acme/api#409' },
    { pullRequest: 'acme/api#409' }
  ])
})

const departed = (over: Partial<QueueRow>) => drawView({ ...fixtures.emptyView, placeholder: null, queue: [{ ...left, ...over }] })
const lint = left.checks[0]

test('a check an agent can be sent for has its own row; one the reason names is not said again', () => {
  const fixable = departed({ tests: [], checks: [{ ...lint, canFix: true }] })
  assert.deepEqual(fixable.buttons[0].press, {
    do: 'request', name: 'fix.dispatch', subject: lint.key, input: { kind: 'check', pullRequest: 'acme/api#409', checkName: 'build / lint', projectId: 'p-api' }
  })
  assert.ok(!fixable.text.includes('Failed:'))
  assert.equal(count(departed({ tests: [], reason: 'The check build / lint failed' }).text, 'build / lint'), 1)
})

test('with nothing to fix, Requeue is what is suggested', () => {
  assert.deepEqual(departed({ tests: [], reason: null }).buttons.slice(0, 1).map(({ label, look }) => [label, look]), [['Requeue', 'primary']])
  assert.ok(departed({ reason: null }).text.includes('Left the queue |'))
})

test('an agent at work, or one that did not start, is said, with its workspace to open', () => {
  const withFix = (agentStarted: boolean) => departed({ tests: [{ ...left.tests[0], canFix: false, canQuarantine: false, quarantined: true, fix: { workspaceId: 'identity:ws-fix', agentStarted } }] })
  assert.match(withFix(true).text, /Flaky \| , high impact, quarantined, agent working on it \| Open its workspace \| Clear/)
  assert.ok(withFix(false).text.includes('the agent did not start'))
})

test('the tests are shown when opened, without those a departure already shows', () => {
  const closed = draw(fixtures.backlog)
  assert.ok(!closed.text.includes('test_export_pagination'))
  const open = draw(fixtures.backlog, { testsOpen: true })
  assert.ok(open.labels.includes('Hide') && open.text.includes('test_invoice_totals | Broken'))
  const both = { ...fixtures.failedView, tests: fixtures.backlogView.tests }
  assert.equal(count(drawView(both, { testsOpen: true }).text, 'test_login_timeout'), 1)
  const only = { ...both, tests: { note: null, rows: fixtures.failedView.queue.flatMap(({ tests }) => tests) } }
  assert.ok(drawView(only, { testsOpen: true }).text.includes('None besides those above.'))
})

test('loading tests says so, and a note stands in for tests that are not there', () => {
  const loading = draw(fixtures.queued, { testsOpen: true, pending: new Set([JSON.stringify({ do: 'show-tests', repository: 'acme/api' })]) })
  assert.ok(loading.labels.includes('Loading…'))
  assert.match(draw(fixtures.featureAbsent, { testsOpen: true }).text, /Test Engine quarantine is not part of/)
})

test('without a queue, or a repository, it says so calmly and what is still watched', () => {
  assert.match(draw(fixtures.noQueue).text, /^docs \| This repository has no merge queue\. You will still hear about your pull requests in api and web\. \| Signed in/)
  assert.match(draw(fixtures.noRepository).text, /^Go to a workspace of a local GitHub repository to see its merge queue\. You will still hear about your pull requests in api\./)
  assert.ok(draw({ ...fixtures.noQueue, watching: ['a/1', 'a/2', 'a/3', 'a/4'] } as Snapshot).text.includes('in 4 other repositories.'))
  for (const calm of [fixtures.noQueue, fixtures.noRepository]) assert.ok(!draw(calm).markup.includes('role="alert"'))
})

test('nothing queued is said once, and a login that is not known is not made up', () => {
  assert.equal(count(draw(fixtures.empty).text, 'Nothing is queued'), 1)
  assert.ok(draw({ ...fixtures.empty, login: null } as Snapshot).text.includes('Connected to Mergify'))
})

test('notes are shown with the repository, and in place of looking for one', () => {
  const notes = ['Mergify is not answering; retrying.']
  assert.equal(count(draw({ ...fixtures.queued, notes } as Snapshot).text, notes[0]), 1)
  const lost = draw({ ...fixtures.scanning, notes } as Snapshot)
  assert.ok(lost.text.includes(notes[0]) && !lost.text.includes('Looking through'))
})

test('a pending press says what it is doing and cannot be pressed', () => {
  const press = draw(fixtures.queued).buttons.find(({ label }) => label === 'Queue')?.press
  const button = draw(fixtures.queued, { pending: new Set([JSON.stringify(press)]) }).buttons.find(({ label }) => label === 'Queueing…')
  assert.equal(button?.isPending, true)
})

test('a refusal is shown once, at its subject, or at the top when that has gone', () => {
  const at = (subject: string) => draw(fixtures.queued, { refusal: { subject, message: 'No.' } }).markup
  const row = at('acme/api#418')
  assert.equal(count(row, 'role="alert"'), 1)
  assert.ok(row.indexOf('role="alert"') > row.indexOf('chore/bump-deps'))
  assert.ok(at('acme/api#1').startsWith('<p class="refusal" role="alert">No.'))
  assert.equal(count(at(CONNECTION), 'role="alert"'), 1)
  assert.equal(count(draw(fixtures.queued, { settingsOpen: true, refusal: { subject: CONNECTION, message: 'No.' } }).markup, 'role="alert"'), 1)
})

test('a branch name cannot put markup in the page', () => {
  const { markup } = drawView({ ...fixtures.queuedView, ready: [{ key: 'acme/api#1', number: 1, branch: '<img src=x onerror=alert(1)>', url: '' }] })
  assert.ok(!markup.includes('<img'))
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

test('two pull requests that failed on one test each have a row of their own, and a refusal shows at one', () => {
  const twice = { ...fixtures.emptyView, placeholder: null, queue: [left, { ...left, key: 'acme/api#410', number: 410 }] }
  const { markup, buttons } = drawView(twice)
  const ids = [...markup.matchAll(/ id="([^"]*)"/g)].map(([, id]) => id)
  assert.equal(new Set(ids).size, ids.length)
  const press = buttons.find(({ label }) => label === 'Quarantine')?.press
  assert.ok(press && 'subject' in press)
  assert.equal(count(drawView(twice, { refusal: { subject: press.subject, message: 'No.' } }).markup, 'role="alert"'), 1)
})

test('only what is in the queue is counted there', () => {
  assert.ok(drawView({ ...fixtures.queuedView, queue: [first, { ...second, kind: 'requested', progress: null }] }).text.includes('1 of yours in the queue'))
})

test('the name of every pull request opens it, whether it failed, is queued or is ready', () => {
  const { links, markup } = draw(fixtures.failed)
  assert.deepEqual(links, [409, 412, 415, 418].map((number) => ({ do: 'open', url: `https://github.com/acme/api/pull/${number}`, pullRequest: `acme/api#${number}` })))
  assert.ok(markup.includes('title="Open fix/cache-eviction on GitHub"'))
})

const settingsWith = (settings: Partial<PluginSettings>, over: Partial<PanelModel> = {}) =>
  draw({ ...fixtures.empty, settings: { ...DEFAULT_SETTINGS, ...settings } } as Snapshot, { settingsOpen: true, ...over })
const chosen = (markup: string) => [...markup.matchAll(/<option value="([^"]*)" selected>([^<]*)</g)].map(([, value, label]) => [value, label])

test('the settings show what is set, each with a label, and the account to disconnect', () => {
  const { markup, text, labels } = settingsWith({})
  assert.deepEqual(chosen(markup), [['system browser', 'Your default browser'], ['claude', 'Claude'], ['30', '30 seconds'], ['300', '5 minutes']])
  for (const [, id] of markup.matchAll(/<select id="([^"]*)"/g)) assert.ok(markup.includes(`<label for="${id}">`))
  assert.deepEqual(labels, ['Done', 'Disconnect'])
  assert.equal(count(text, 'Signed in as octo-dev'), 1)
})

test("choosing Orca's browser says what it needs; an interval set elsewhere is still offered", () => {
  assert.ok(!settingsWith({}).text.includes('signed in to GitHub'))
  assert.ok(settingsWith({ openPullRequestsIn: 'orca browser' }).text.includes("signed in to GitHub in Orca's browser"))
  assert.deepEqual(chosen(settingsWith({ activePollSeconds: 45, idlePollSeconds: 3600 }).markup).slice(2), [['45', '45 seconds'], ['3600', '1 hour']])
})

test('a refused setting says so beside it', () => {
  const { markup } = settingsWith({}, { refusal: { subject: 'setting fixAgent', message: 'Orca did not answer.' } })
  assert.match(markup, /name="fixAgent"[\s\S]*role="alert">Orca did not answer\.<\/p><\/div>\s*<div class="setting"><label for="setting-activePollSeconds"/)
})
