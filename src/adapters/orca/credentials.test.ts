import { assert, hostError, test } from 'orca/testing'
import { ok, refuse } from '../../application/ports.ts'
import { createCredentials } from './credentials.ts'
import { mountOrca } from './mount.ts'

const throwing = (code: string, message?: string) => () => {
  throw hostError(code, message)
}

test('the token is stored only in secrets, under one key', async () => {
  const m = await mountOrca({})
  const c = createCredentials(m.orca)
  assert.deepEqual(await c.store('mut_test_0000'), ok(undefined))
  assert.equal(await c.token(), 'mut_test_0000')
  assert.deepEqual(m.host.data().secrets, { 'mergify.token': 'mut_test_0000' })
  assert.deepEqual(m.host.data().storage, {})
  assert.deepEqual(m.host.data().settings, {})
  assert.deepEqual(m.worker.logs, [])
  assert.deepEqual(m.worker.refusals, [])
})

test('absent is null; clear removes it; clearing twice is fine', async () => {
  const m = await mountOrca({ secrets: { 'mergify.token': 'mut_test_0000' } })
  const c = createCredentials(m.orca)
  assert.deepEqual(await c.clear(), ok(undefined))
  assert.deepEqual(await c.clear(), ok(undefined))
  assert.equal(await c.token(), null)
  assert.deepEqual(m.host.data().secrets, {})
})

test('a token that could not be removed is a refusal, not reported as removed', async () => {
  const m = await mountOrca({ results: { 'secrets.delete': throwing('action_failed', 'could not write') } })
  assert.deepEqual(await createCredentials(m.orca).clear(), refuse('secrets-unavailable'))
})

test('when secrets cannot be protected at rest the token is refused, not stored', async () => {
  const m = await mountOrca({ results: { 'secrets.protection': { status: 'unavailable' } } })
  assert.deepEqual(await createCredentials(m.orca).store('mut_test_0000'), refuse('secrets-unavailable'))
  assert.deepEqual(m.host.data().secrets, {})
})

test('a failing secrets store is a refusal that carries no token', async () => {
  const m = await mountOrca({ results: { 'secrets.set': throwing('action_failed', 'could not write mut_test_0000') } })
  assert.deepEqual(await createCredentials(m.orca).store('mut_test_0000'), refuse('secrets-unavailable'))
  assert.deepEqual(m.worker.logs, [])
})

test('an unreadable secrets store reads as not connected rather than throwing', async () => {
  const m = await mountOrca({ results: { 'secrets.get': throwing('unavailable') } })
  assert.equal(await createCredentials(m.orca).token(), null)
})
