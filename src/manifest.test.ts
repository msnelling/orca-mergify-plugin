// Pins the facts of orca-plugin.json that the code relies on.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { assert, test } from 'orca/testing'
import { AGENTS, BROWSERS, DEFAULT_SETTINGS, FIX_PULL_REQUESTS, POLLS, PULL_REQUESTS_FROM } from './application/settings.ts'

type Manifest = {
  engines: { orca: string }
  capabilities: { kind: string }[]
  contributes: {
    panels?: { id: string; title: string; icon: { path: string; viewBox: string; mode: string }; entry: string; ui: string }[]
    events?: { on: string }[]
    commands?: { id: string; title: string; when?: string }[]
    statusBarItems?: { id: string; text: string; icon: string; tooltip: string; command: string }[]
    settings?: { key: string; type: string; default: unknown; enum?: string[]; minimum?: number; maximum?: number }[]
  }
}

const m: Manifest = JSON.parse(readFileSync(join(process.cwd(), 'orca-plugin.json'), 'utf8'))

test('floors Orca at the first version that draws a panel icon from a path', () => assert.equal(m.engines.orca, '>=1.4.274'))
test('asks for exactly the capabilities the design lists', () => assert.deepEqual(m.capabilities.map((c) => c.kind).sort(),
  ['agent:launch', 'notifications:show', 'secrets:own', 'settings:own', 'storage:own', 'workspace:create', 'workspace:read', 'workspace:write']))
test('subscribes to the three workspace events', () => assert.deepEqual(m.contributes.events, [{ on: 'workspace.created' }, { on: 'workspace.removed' }, { on: 'workspace.changed' }]))
test('declares the settings with the defaults, the choices and the bounds the code applies', () => {
  const poll = (key: keyof typeof POLLS) => [key, 'integer', POLLS[key].fallback, undefined, POLLS[key].minimum, POLLS[key].maximum]
  assert.deepEqual(
    m.contributes.settings?.map((s) => [s.key, s.type, s.default, s.enum, s.minimum, s.maximum]),
    [
      ['openPullRequestsIn', 'string', DEFAULT_SETTINGS.openPullRequestsIn, [...BROWSERS], undefined, undefined],
      ['showPullRequestsFrom', 'string', DEFAULT_SETTINGS.showPullRequestsFrom, [...PULL_REQUESTS_FROM], undefined, undefined],
      poll('activePollSeconds'),
      poll('idlePollSeconds'),
      ['fixAgent', 'string', DEFAULT_SETTINGS.fixAgent, [...AGENTS], undefined, undefined],
      ['fixPullRequestsAs', 'string', DEFAULT_SETTINGS.fixPullRequestsAs, [...FIX_PULL_REQUESTS], undefined, undefined]
    ]
  )
})
test('the panel is a page of its own, under the icon of Mergify', () => {
  const [panel, ...others] = m.contributes.panels ?? []
  assert.deepEqual([panel.id, panel.title, panel.entry, panel.ui, others], ['mergify', 'Mergify', 'src/presentation/panel/main.ts', 'html', []])
  assert.ok(existsSync(join(process.cwd(), panel.entry)))
  assert.deepEqual([panel.icon.viewBox, panel.icon.mode], ['0 0 15 15', 'fill'])
  // Orca shows its default icon instead of a longer path.
  assert.ok(panel.icon.path.startsWith('M') && panel.icon.path.length <= 4096)
})
test('four commands, and one status bar item whose press refreshes', () => {
  assert.deepEqual(m.contributes.commands, [
    { id: 'queue', title: 'Mergify: Queue pull request', when: 'workspace' },
    { id: 'dequeue', title: 'Mergify: Dequeue pull request', when: 'workspace' },
    { id: 'refresh', title: 'Mergify: Refresh' },
    { id: 'disconnect', title: 'Mergify: Disconnect' }
  ])
  assert.deepEqual(m.contributes.statusBarItems, [{ id: 'queue', text: 'Mergify', icon: 'layers', tooltip: 'Mergify: press to refresh', command: 'refresh' }])
})
