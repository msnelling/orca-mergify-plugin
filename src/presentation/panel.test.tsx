import { assert, hostError, type MockRequests, mockHost, mount, test } from 'orca/testing'
import * as fixtures from './fixtures.ts'
import * as panel from './panel.tsx'

const TOKEN = 'mut_test_0000'

const notConnected = (requests: MockRequests = {}) =>
  mount(panel, { host: mockHost({ requests: { 'state.get': fixtures.disconnected, ...requests } }) })

test('before the worker answers, the panel shows a loading placeholder and no controls', async () => {
  const view = await mount(panel.default)
  assert.ok(view.find({ type: 'Skeleton' }))
  assert.equal(view.findAll({ type: 'Button' }).length, 0)
  await view.unmount()
})

test('not connected shows only the two ways to connect', async () => {
  const view = await notConnected()
  assert.deepEqual(view.findAll({ type: 'Button' }).map((button) => button.text), ['Use Mergify CLI login', 'Save'])
  assert.ok(view.find({ type: 'Text', text: 'or paste a token' }))
  assert.equal(view.find({ type: 'Input', label: 'Mergify token' })?.props.type, 'password')
  assert.equal(view.findAll({ type: 'Heading' }).length, 0)
  assert.equal(view.findAll({ type: 'Callout' }).length, 0)
  assert.deepEqual([view.errors, view.refusals, view.warnings], [[], [], []])
  await view.unmount()
})

test('saving a token sends it to the worker once and clears the field; the token is never persisted or drawn', async () => {
  const sent: string[] = []
  const view = await notConnected({
    'connection.saveToken': ({ token }) => {
      sent.push(token)
      return { ok: true }
    }
  })
  await view.type({ type: 'Input' }, TOKEN)
  await view.press({ text: 'Save' })
  assert.deepEqual(sent, [TOKEN])
  assert.equal(view.valueOf({ type: 'Input' }), '')
  assert.ok(!JSON.stringify([view.persisted, view.tree()]).includes(TOKEN))
  await view.unmount()
})

test('Enter in the token field saves too', async () => {
  const sent: string[] = []
  const view = await notConnected({
    'connection.saveToken': ({ token }) => {
      sent.push(token)
      return { ok: true }
    }
  })
  await view.type({ type: 'Input' }, TOKEN, { submit: true })
  assert.deepEqual(sent, [TOKEN])
  assert.equal(view.valueOf({ type: 'Input' }), '')
  await view.unmount()
})

test("a refused token shows the worker's message inline and keeps the field for another try", async () => {
  const view = await notConnected({ 'connection.saveToken': { ok: false, message: 'Mergify rejected this token.' } })
  await view.type({ type: 'Input' }, TOKEN)
  await view.press({ text: 'Save' })
  assert.equal(view.findAll({ type: 'Callout', text: /Mergify rejected this token\./ }).length, 1)
  assert.equal(view.valueOf({ type: 'Input' }), TOKEN)
  await view.unmount()
})

test('the next try takes the last refusal away', async () => {
  let refused = true
  const view = await notConnected({
    'connection.saveToken': () => (refused ? { ok: false, message: 'Mergify rejected this token.' } : { ok: true })
  })
  await view.type({ type: 'Input' }, TOKEN)
  await view.press({ text: 'Save' })
  assert.ok(view.find({ type: 'Callout' }))
  refused = false
  await view.press({ text: 'Save' })
  assert.equal(view.find({ type: 'Callout' }), null)
  await view.unmount()
})

test('the CLI login button asks the worker and shows its refusal', async () => {
  const view = await notConnected({ 'connection.useCli': { ok: false, message: 'The mergify CLI is not logged in.' } })
  await view.press({ text: 'Use Mergify CLI login' })
  assert.ok(view.find({ type: 'Callout', text: /not logged in/ }))
  await view.unmount()
})

test('connecting through the CLI drops a token that was typed but not saved', async () => {
  const view = await notConnected({ 'connection.useCli': { ok: true } })
  await view.type({ type: 'Input' }, TOKEN)
  await view.press({ text: 'Use Mergify CLI login' })
  assert.equal(view.valueOf({ type: 'Input' }), '')
  await view.unmount()
})

test('a rejected request is shown, not thrown', async () => {
  const view = await notConnected({
    'connection.useCli': () => {
      throw hostError('timeout')
    }
  })
  await view.press({ text: 'Use Mergify CLI login' })
  assert.ok(view.find({ type: 'Callout', text: "Orca could not reach the plugin's worker." }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('a failing state.get shows a retry instead of loading for ever', async () => {
  let fail = true
  const view = await notConnected({
    'state.get': () => {
      if (fail) throw hostError('unavailable')
      return fixtures.disconnected
    }
  })
  assert.ok(view.find({ text: 'Retry' }))
  assert.equal(view.find({ type: 'Skeleton' }), null)
  fail = false
  await view.press({ text: 'Retry' })
  assert.ok(view.find({ text: 'Save' }))
  assert.equal(view.find({ text: 'Retry' }), null)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('a state.changed post replaces what is shown', async () => {
  const view = await notConnected()
  assert.ok(view.find({ text: 'Save' }))
  await view.post('state.changed', fixtures.empty)
  assert.equal(view.find({ text: 'Save' }), null)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
