import { assert, test } from 'orca/testing'
import { mountOrca } from './mount.ts'
import { createSettings } from './settings.ts'

const defaults = { intervals: { activeMs: 30_000, idleMs: 300_000 }, agent: 'claude' }

const read = async (settings: Record<string, string | number | null>) => createSettings((await mountOrca({ settings })).orca).read()

test('defaults apply when nothing is set (the mock host does not supply manifest defaults)', async () => {
  assert.deepEqual(await read({}), defaults)
})

test('set values are read in seconds and clamped to the manifest bounds; wrong types fall back', async () => {
  assert.deepEqual(await read({ activePollSeconds: 45, idlePollSeconds: 900, fixAgent: 'codex' }), { intervals: { activeMs: 45_000, idleMs: 900_000 }, agent: 'codex' })
  assert.deepEqual(await read({ activePollSeconds: 1, idlePollSeconds: 999_999, fixAgent: '' }), { intervals: { activeMs: 10_000, idleMs: 3_600_000 }, agent: 'claude' })
  assert.deepEqual(await read({ activePollSeconds: 'fast', idlePollSeconds: null, fixAgent: 7 }), defaults)
})
