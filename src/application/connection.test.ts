import { assert, test } from 'orca/testing'

import { type ConnectionState, createConnection } from './connection.ts'
import { fakeCredentials, fakeImporter, fakeStore, fakeVerifier } from './fakes.ts'
import { type Credentials, EMPTY_TRACKING, ok, refuse, type TokenImporter, type TokenVerifier, type TrackingState } from './ports.ts'

type Overrides = {
  token?: string
  tracking?: TrackingState
  verify?: TokenVerifier['verify']
  importToken?: TokenImporter['importToken']
  store?: Credentials['store']
  clear?: Credentials['clear']
  /** Makes the stored tracking state impossible to read, and so to change. */
  unreadable?: boolean
}

function make(over: Overrides = {}) {
  const credentials = fakeCredentials(over.token)
  const verifier = fakeVerifier()
  const importer = fakeImporter()
  const store = fakeStore(over.tracking)
  if (over.store) credentials.store = over.store
  if (over.clear) credentials.clear = over.clear
  if (over.unreadable) {
    const fail = async () => {
      throw new Error('tracking state could not be read')
    }
    store.load = fail
    store.update = fail
  }
  if (over.verify) verifier.verify = over.verify
  if (over.importToken) importer.importToken = over.importToken
  let refreshes = 0
  const refresh = () => {
    refreshes += 1
  }
  let backlogResets = 0
  const resetReadings = () => {
    // The refresh that follows must find the backlog already gone.
    assert.equal(refreshes, 0)
    backlogResets += 1
  }
  const accountChanges: boolean[] = []
  const accountChanged = (connected: boolean) => {
    // The refresh that follows must find the watch already told.
    assert.equal(refreshes, 0)
    accountChanges.push(connected)
  }
  const seen: ConnectionState[] = []
  const changed = () => void seen.push(connection.state())
  const connection = createConnection({ credentials, verifier, importer, store, resetReadings, accountChanged, refresh, changed })
  return { seen, importer, connection, credentials, verifier, store, refreshes: () => refreshes, backlogResets: () => backlogResets, accountChanges }
}

const tracked: TrackingState = { ...EMPTY_TRACKING, lastSeenAt: { 'acme/api': 5 } }

test('a pasted token is verified with Mergify before it is stored, then a refresh runs', async () => {
  const { connection, credentials, verifier, refreshes } = make()
  assert.deepEqual(await connection.connectWithToken('  mut_test_0000\n'), ok(undefined))
  assert.deepEqual(verifier.calls.map((c) => c.args), [['mut_test_0000']])
  assert.deepEqual(await credentials.token(), ok('mut_test_0000'))
  assert.equal(refreshes(), 1)
})

test('a token Mergify refuses is never stored', async () => {
  const { connection, credentials, refreshes } = make({ verify: async () => refuse('credential-rejected') })
  assert.equal((await connection.connectWithToken('mut_test_0000')).ok, false)
  assert.deepEqual(await credentials.token(), ok(null))
  assert.equal(refreshes(), 0)
})

test('an unverifiable token (Mergify unreachable) is not stored either', async () => {
  const { connection, credentials } = make({ verify: async () => refuse('unavailable') })
  assert.deepEqual(await connection.connectWithToken('mut_test_0000'), refuse('unavailable'))
  assert.deepEqual(await credentials.token(), ok(null))
})

for (const bad of ['', '   ', 'ghp_notmergify', 'mut_', 'mut_has space', 'mut_a\nmut_b']) {
  test(`refuses ${JSON.stringify(bad)} as invalid without calling Mergify`, async () => {
    const { connection, verifier } = make()
    assert.deepEqual(await connection.connectWithToken(bad), refuse('invalid-token'))
    assert.equal(verifier.calls.length, 0)
  })
}

test('a refusal never echoes the token', async () => {
  const { connection } = make({ verify: async () => refuse('credential-rejected', 'Forbidden') })
  assert.ok(!JSON.stringify(await connection.connectWithToken('mut_test_0000')).includes('mut_test_0000'))
})

test('the CLI import goes through the same verification', async () => {
  const { connection, credentials, verifier } = make({ importToken: async () => ok('mut_test_0000') })
  assert.deepEqual(await connection.connectWithCli(), ok(undefined))
  assert.equal(verifier.calls.length, 1)
  assert.deepEqual(await credentials.token(), ok('mut_test_0000'))
})

test('a failed CLI import is relayed and stores nothing', async () => {
  const { connection, credentials } = make({ importToken: async () => refuse('cli-not-logged-in') })
  assert.deepEqual(await connection.connectWithCli(), refuse('cli-not-logged-in'))
  assert.deepEqual(await credentials.token(), ok(null))
})

test('a secrets store that cannot protect the token refuses the connection', async () => {
  const { connection } = make({ store: async () => refuse('secrets-unavailable') })
  assert.deepEqual(await connection.connectWithToken('mut_test_0000'), refuse('secrets-unavailable'))
})

test('a refused token leaves the previous account and what was tracked for it alone', async () => {
  const { connection, credentials, store, refreshes, backlogResets } = make({ token: 'mut_old_0000', tracking: tracked, store: async () => refuse('secrets-unavailable') })
  assert.deepEqual(await connection.connectWithToken('mut_test_0000'), refuse('secrets-unavailable'))
  assert.deepEqual(await credentials.token(), ok('mut_old_0000'))
  assert.deepEqual(store.current(), tracked)
  assert.deepEqual([refreshes(), backlogResets()], [0, 0])
})

test('disconnect clears the token and every tracked fact of that account, then refreshes', async () => {
  const { connection, credentials, store, refreshes, backlogResets } = make({ token: 'mut_test_0000', tracking: tracked })
  assert.deepEqual(await connection.disconnect(), ok(undefined))
  assert.deepEqual(await credentials.token(), ok(null))
  assert.deepEqual(store.current(), EMPTY_TRACKING)
  assert.deepEqual([refreshes(), backlogResets()], [1, 1])
})

test('a token that cannot be deleted stops the disconnect: it is still connected, so nothing else is reset', async () => {
  const { connection, store, refreshes, backlogResets } = make({ token: 'mut_test_0000', tracking: tracked, clear: async () => refuse('secrets-unavailable') })
  assert.deepEqual(await connection.disconnect(), refuse('secrets-unavailable'))
  assert.deepEqual(store.current(), tracked)
  assert.deepEqual([refreshes(), backlogResets()], [0, 0])
})

test('once the token is cleared, a failed reset does not stop the disconnect', async () => {
  const { connection, credentials, refreshes, backlogResets } = make({ token: 'mut_test_0000', tracking: tracked, unreadable: true })
  assert.deepEqual(await connection.disconnect(), ok(undefined))
  assert.deepEqual(await credentials.token(), ok(null))
  assert.deepEqual([refreshes(), backlogResets()], [1, 1])
})

test('while the tracking state cannot be read, connecting changes nothing: the previous account stays with its own state', async () => {
  const { connection, credentials, store, refreshes } = make({ token: 'mut_old_0000', tracking: tracked, unreadable: true })
  assert.deepEqual(await connection.connectWithToken('mut_test_0000'), refuse('host-unavailable'))
  assert.deepEqual(await credentials.token(), ok('mut_old_0000'))
  assert.deepEqual(credentials.calls.filter(({ method }) => method !== 'token'), [])
  assert.deepEqual(store.current(), tracked)
  assert.equal(refreshes(), 0)
})

test('connecting replaces a previous account and drops what was tracked for it, its test list included', async () => {
  const { connection, store, backlogResets } = make({ token: 'mut_old_0000', tracking: tracked })
  await connection.connectWithToken('mut_test_0000')
  assert.deepEqual(store.current(), EMPTY_TRACKING)
  assert.equal(backlogResets(), 1)
})

test('dropping a token Mergify rejected does what a disconnect does, but keeps the reason', async () => {
  const { connection, credentials, store, refreshes, backlogResets, accountChanges } = make({ token: 'mut_test_0000', tracking: tracked })
  assert.deepEqual(await connection.dropRejectedToken(), ok(undefined))
  assert.deepEqual(await credentials.token(), ok(null))
  assert.deepEqual(store.current(), EMPTY_TRACKING)
  assert.deepEqual([refreshes(), backlogResets(), accountChanges], [1, 1, []])
})

test('a rejected token that cannot be deleted takes what was tracked with it all the same', async () => {
  const { connection, store, refreshes, backlogResets, accountChanges } = make({ token: 'mut_test_0000', tracking: tracked, clear: async () => refuse('secrets-unavailable') })
  assert.deepEqual(await connection.dropRejectedToken(), refuse('secrets-unavailable'))
  assert.deepEqual(store.current(), EMPTY_TRACKING)
  assert.deepEqual([refreshes(), backlogResets(), accountChanges], [1, 1, []])
})

test('the watch is told that the user has connected or disconnected, not when either is refused', async () => {
  const done = make({ token: 'mut_test_0000' })
  await done.connection.disconnect()
  assert.deepEqual(done.accountChanges, [false])
  const connected = make()
  await connected.connection.connectWithToken('mut_test_0000')
  assert.deepEqual(connected.accountChanges, [true])
  const refused = make({ clear: async () => refuse('secrets-unavailable'), store: async () => refuse('secrets-unavailable') })
  await refused.connection.disconnect()
  await refused.connection.connectWithToken('mut_test_0000')
  assert.deepEqual(refused.accountChanges, [])
})

/** Each state told, as the step reached and why it stopped there, or the login once connected. */
const steps = (seen: ConnectionState[]) => seen.map(({ attempt, login }) => (attempt ? [attempt.means, attempt.step, attempt.refusal?.code ?? null] : login))

test('each step is told as it is reached, and at the end who is signed in', async () => {
  const cli = make()
  await cli.connection.connectWithCli()
  assert.deepEqual(steps(cli.seen), [['cli', 'credential', null], ['cli', 'account', null], 'octo-dev'])
  const pasted = make()
  await pasted.connection.connectWithToken('mut_test_0000')
  assert.deepEqual(steps(pasted.seen), [['token', 'credential', null], ['token', 'account', null], 'octo-dev'])
})

test('a refusal is told at the step it stopped at, and stays until it is abandoned or tried again', async () => {
  const noLogin = make({ importToken: async () => refuse('cli-not-logged-in') })
  await noLogin.connection.connectWithCli()
  assert.deepEqual(steps(noLogin.seen).at(-1), ['cli', 'credential', 'cli-not-logged-in'])
  noLogin.connection.abandonAttempt()
  assert.deepEqual(noLogin.seen.at(-1), { login: null, attempt: null })
  const rejected = make({ verify: async () => refuse('credential-rejected') })
  await rejected.connection.connectWithToken('mut_test_0000')
  assert.deepEqual(steps(rejected.seen).at(-1), ['token', 'account', 'credential-rejected'])
  rejected.verifier.verify = async () => ok({ login: 'octo-dev' })
  await rejected.connection.connectWithToken('mut_test_0000')
  assert.deepEqual(rejected.connection.state(), { login: 'octo-dev', attempt: null })
})

test('an attempt that throws does not look as if it were still under way', async () => {
  const { connection } = make({
    verify: async () => {
      throw new Error('boom')
    }
  })
  await assert.rejects(connection.connectWithToken('mut_test_0000'))
  assert.equal(connection.state().attempt?.refusal?.code, 'unknown')
})

test('an abandoned attempt connects nothing, however late its answer comes', async () => {
  const m = make({ importToken: async () => ok('mut_test_0000') })
  m.verifier.verify = async () => {
    m.connection.abandonAttempt()
    return ok({ login: 'octo-dev' })
  }
  assert.deepEqual(await m.connection.connectWithCli(), ok(undefined))
  assert.deepEqual(m.connection.state(), { login: null, attempt: null })
  assert.deepEqual([await m.credentials.token(), m.refreshes(), m.accountChanges], [ok(null), 0, []])
})

test('of two attempts only the later one counts', async () => {
  const m = make()
  let answerFirst = (_: Awaited<ReturnType<TokenVerifier['verify']>>) => {}
  m.verifier.verify = (token) => (token === 'mut_first' ? new Promise((resolve) => { answerFirst = resolve }) : Promise.resolve(ok({ login: 'second' })))
  const first = m.connection.connectWithToken('mut_first')
  await m.connection.connectWithToken('mut_second')
  answerFirst(refuse('credential-rejected'))
  await first
  assert.deepEqual(m.connection.state(), { login: 'second', attempt: null })
  assert.deepEqual(await m.credentials.token(), ok('mut_second'))
})

test('giving up answers at once, though Mergify, or the CLI, never does', async () => {
  const never = () => new Promise<never>(() => {})
  for (const over of [{ importToken: never }, { verify: never }]) {
    const m = make(over)
    const connecting = m.connection.connectWithCli()
    await new Promise((resolve) => setImmediate(resolve))
    m.connection.abandonAttempt()
    assert.deepEqual(await connecting, ok(undefined))
    assert.deepEqual(m.connection.state(), { login: null, attempt: null })
  }
})

for (const [how, leave] of [
  ['abandoned', (m: ReturnType<typeof make>) => m.connection.abandonAttempt()],
  ['followed by a disconnect', (m: ReturnType<typeof make>) => void m.connection.disconnect()]
] as const) {
  test(`an attempt ${how} while its token is being saved leaves nothing behind`, async () => {
    const m = make()
    const { store } = m.credentials
    m.credentials.store = async (token, login) => {
      const stored = await store(token, login)
      leave(m)
      return stored
    }
    await m.connection.connectWithCli()
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(m.connection.state(), { login: null, attempt: null })
    assert.deepEqual([await m.credentials.token(), m.accountChanges.includes(true)], [ok(null), false])
  })
}

test('who is signed in is known again after a restart, and forgotten on leaving', async () => {
  const m = make()
  await m.connection.connectWithCli()
  const restarted = createConnection({ credentials: m.credentials, verifier: m.verifier, importer: m.importer, store: m.store, resetReadings: () => {}, accountChanged: () => {}, changed: () => {}, refresh: () => {} })
  await restarted.restore()
  assert.equal(restarted.state().login, 'octo-dev')
  await restarted.disconnect()
  assert.equal(restarted.state().login, null)
  await restarted.connectWithCli()
  await restarted.dropRejectedToken()
  assert.equal(restarted.state().login, null)
})

test('a connection that starts while the worker still finds out who was signed in is not lost', async () => {
  const m = make()
  const restoring = m.connection.restore()
  const connecting = m.connection.connectWithCli()
  await Promise.all([restoring, connecting])
  assert.deepEqual(m.connection.state(), { login: 'octo-dev', attempt: null })
  assert.equal(m.refreshes(), 1)
})
