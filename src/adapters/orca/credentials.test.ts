import { assert, test } from 'orca/testing'
import { ok, refuse } from '../../application/ports.ts'
import { createCredentials } from './credentials.ts'
import { mountOrca, throwing, unavailable } from './mount.ts'

test('the token and whose it is are stored only in secrets', async () => {
  const m = await mountOrca({})
  const c = createCredentials(m.orca)
  assert.deepEqual(await c.store('mut_test_0000', 'octo-dev'), ok(undefined))
  assert.deepEqual(await c.token(), ok('mut_test_0000'))
  assert.equal(await c.login(), 'octo-dev')
  assert.deepEqual(m.host.data().secrets, { 'mergify.token': 'mut_test_0000', 'mergify.login': 'octo-dev' })
  assert.deepEqual(m.host.data().storage, {})
  assert.deepEqual(m.host.data().settings, {})
  assert.deepEqual(m.worker.logs, [])
  assert.deepEqual(m.worker.refusals, [])
})

test('absent is null; clear removes it; clearing twice is fine', async () => {
  const m = await mountOrca({ secrets: { 'mergify.token': 'mut_test_0000', 'mergify.login': 'octo-dev' } })
  const c = createCredentials(m.orca)
  assert.deepEqual(await c.clear(), ok(undefined))
  assert.deepEqual(await c.clear(), ok(undefined))
  assert.deepEqual(await c.token(), ok(null))
  assert.deepEqual(m.host.data().secrets, {})
})

test('a token that could not be removed is a refusal, not reported as removed', async () => {
  const m = await mountOrca({ results: { 'secrets.delete': throwing('action_failed', 'could not write') } })
  assert.deepEqual(await createCredentials(m.orca).clear(), refuse('secrets-unavailable'))
})

test('when secrets cannot be protected at rest the token is refused, not stored', async () => {
  const m = await mountOrca({ results: { 'secrets.protection': { status: 'unavailable' } } })
  assert.deepEqual(await createCredentials(m.orca).store('mut_test_0000', 'octo-dev'), refuse('secrets-unavailable'))
  assert.deepEqual(m.host.data().secrets, {})
})

test('a failing secrets store is a refusal that carries no token', async () => {
  const m = await mountOrca({ results: { 'secrets.set': throwing('action_failed', 'could not write mut_test_0000') } })
  assert.deepEqual(await createCredentials(m.orca).store('mut_test_0000', 'octo-dev'), refuse('secrets-unavailable'))
  assert.deepEqual(m.worker.logs, [])
})

test('a token that cannot be read is a refusal, not reported as absent', async () => {
  const m = await mountOrca({ results: { 'secrets.get': unavailable } })
  assert.deepEqual(await createCredentials(m.orca).token(), refuse('secrets-unavailable'))
})

test('a login that is absent, or cannot be read, is null: it is only ever shown', async () => {
  assert.equal(await createCredentials((await mountOrca({})).orca).login(), null)
  assert.equal(await createCredentials((await mountOrca({ results: { 'secrets.get': unavailable } })).orca).login(), null)
})
