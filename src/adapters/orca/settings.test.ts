import { assert, test } from 'orca/testing'
import { ok, refuse } from '../../application/ports.ts'
import { DEFAULT_SETTINGS } from '../../application/settings.ts'
import { mountOrca, unavailable } from './mount.ts'
import { createSettings } from './settings.ts'

test('the defaults are held until the settings are read', async () => {
  const settings = createSettings((await mountOrca({ settings: { fixAgent: 'codex' } })).orca)
  assert.deepEqual(settings.held(), DEFAULT_SETTINGS)
  assert.equal((await settings.read()).fixAgent, 'codex')
  assert.equal(settings.held().fixAgent, 'codex')
})

test('a change is stored and held once it is answered', async () => {
  const m = await mountOrca({})
  const settings = createSettings(m.orca)
  assert.deepEqual(await settings.change('openPullRequestsIn', 'orca browser'), ok(undefined))
  assert.equal(settings.held().openPullRequestsIn, 'orca browser')
  assert.deepEqual(m.host.data().settings, { openPullRequestsIn: 'orca browser' })
})

test('a change Orca does not take is refused, and nothing is held of it', async () => {
  const settings = createSettings((await mountOrca({ results: { 'settings.set': unavailable } })).orca)
  assert.deepEqual(await settings.change('fixAgent', 'codex'), refuse('host-unavailable'))
  assert.deepEqual(settings.held(), DEFAULT_SETTINGS)
})
