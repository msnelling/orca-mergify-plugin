import { assert, hostError, test } from 'orca/testing'
import type { StatusBarModel } from '../../application/ports.ts'
import { mountOrca } from './mount.ts'
import { createStatusBar } from './status-bar.ts'

const queued: StatusBarModel = { text: 'Queue 2 · #412 1st', tone: 'neutral', tooltip: 'Refresh Mergify' }

test('the model updates the one item', async () => {
  const m = await mountOrca({})
  await createStatusBar(m.orca).show(queued)
  assert.deepEqual(m.host.callsOf('statusBar.update'), [{ id: 'queue', text: 'Queue 2 · #412 1st', tone: 'neutral', tooltip: 'Refresh Mergify' }])
})

test('text and tooltip are cut to the host limits; an identical model is not sent twice', async () => {
  const m = await mountOrca({})
  const bar = createStatusBar(m.orca)
  const model: StatusBarModel = { text: 't'.repeat(100), tone: 'danger', tooltip: 'p'.repeat(400) }
  await bar.show(model)
  await bar.show(model)
  const sent = m.host.callsOf('statusBar.update') as { text: string; tooltip: string }[]
  assert.deepEqual([sent.length, sent[0].text.length, sent[0].tooltip.length], [1, 64, 256])
})

test('a changed model is sent, also when it changes back', async () => {
  const m = await mountOrca({})
  const bar = createStatusBar(m.orca)
  await bar.show(queued)
  await bar.show({ ...queued, tone: 'danger' })
  await bar.show(queued)
  assert.deepEqual((m.host.callsOf('statusBar.update') as { tone: string }[]).map(({ tone }) => tone), ['neutral', 'danger', 'neutral'])
})

test('a failing host does not throw, and the model it refused is sent again', async () => {
  const m = await mountOrca({
    results: {
      'statusBar.update': () => {
        throw hostError('unavailable')
      }
    }
  })
  const bar = createStatusBar(m.orca)
  await bar.show(queued)
  await bar.show(queued)
  assert.equal(m.host.callsOf('statusBar.update').length, 2)
})
