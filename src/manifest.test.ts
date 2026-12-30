// Pins the facts of orca-plugin.json that the code relies on.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { assert, test } from 'orca/testing'

type Manifest = {
  engines: { orca: string }
  capabilities: { kind: string }[]
  contributes: {
    panels?: { id: string; title: string; icon: string; entry: string; ui: string }[]
    events?: { on: string }[]
    settings?: { key: string; type: string; default: unknown; minimum?: number; maximum?: number }[]
  }
}

const m: Manifest = JSON.parse(readFileSync(join(process.cwd(), 'orca-plugin.json'), 'utf8'))

test('floors Orca at the first version with workspace:create', () => assert.equal(m.engines.orca, '>=1.4.259'))
test('asks for exactly the capabilities the design lists', () => assert.deepEqual(m.capabilities.map((c) => c.kind).sort(),
  ['agent:launch', 'notifications:show', 'secrets:own', 'settings:own', 'storage:own', 'workspace:create', 'workspace:read', 'workspace:write']))
test('subscribes to the three workspace events', () => assert.deepEqual(m.contributes.events, [{ on: 'workspace.created' }, { on: 'workspace.removed' }, { on: 'workspace.changed' }]))
test('declares poll intervals and the fixing agent as settings', () => assert.deepEqual(
  m.contributes.settings?.map((s) => [s.key, s.type, s.default, s.minimum, s.maximum]),
  [['activePollSeconds', 'integer', 30, 10, 600], ['idlePollSeconds', 'integer', 300, 60, 3600], ['fixAgent', 'string', 'claude', undefined, undefined]]))
test('the panel entry is the presentation panel, with its check file beside it', () => {
  assert.deepEqual(m.contributes.panels, [{ id: 'mergify', title: 'Mergify', icon: 'branch', entry: 'src/presentation/panel.tsx', ui: 'components' }])
  assert.ok(existsSync(join(process.cwd(), 'src/presentation/panel.check.ts')))
})
