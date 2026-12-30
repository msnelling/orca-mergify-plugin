import { assert, hostError, test } from 'orca/testing'
import type { Notice } from '../../application/ports.ts'
import { mountOrca } from './mount.ts'
import { createNotifier } from './notifier.ts'

const merged412: Notice = { kind: 'merged', pullRequest: { repository: { owner: 'acme', name: 'api' }, number: 412 }, branch: 'fix/cache-eviction' }

test('a notice is formatted by the given formatter and shown', async () => {
  const m = await mountOrca({})
  const formatted: Notice[] = []
  const notifier = createNotifier(m.orca, (notice) => {
    formatted.push(notice)
    return { title: '#412 merged', body: 'acme/api' }
  })
  await notifier.notify(merged412)
  assert.deepEqual(formatted, [merged412])
  assert.deepEqual(m.host.callsOf('notifications.show'), [{ title: '#412 merged', body: 'acme/api' }])
})

test('a notice without a body sends no body field', async () => {
  const m = await mountOrca({})
  await createNotifier(m.orca, () => ({ title: 'Queued #418' })).notify(merged412)
  assert.deepEqual(m.host.callsOf('notifications.show'), [{ title: 'Queued #418' }])
})

test('notifications switched off, or a failing host, never throw', async () => {
  const failing = () => {
    throw hostError('unavailable')
  }
  for (const result of [{ delivered: false }, failing]) {
    const m = await mountOrca({ results: { 'notifications.show': result } })
    await createNotifier(m.orca, () => ({ title: 't' })).notify(merged412)
  }
})
