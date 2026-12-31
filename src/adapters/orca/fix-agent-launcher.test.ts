import { assert, test } from 'orca/testing'
import { ok, refuse } from '../../application/ports.ts'
import { createFixAgentLauncher } from './fix-agent-launcher.ts'
import { mountOrca, throwing, unavailable, workspaceRow } from './mount.ts'

const req = { projectId: 'p-api', name: 'fix-flaky-test-login-timeout', baseBranch: 'main', agent: 'claude', brief: 'Fix test_login_timeout.' }

/** The workspace as Orca lists it, on the branch it made. */
const listedOn = (branch: string) => ({ workspaces: [workspaceRow({ id: 'identity:ws-fix', name: req.name, branch })], truncated: false })

test('creates the workspace from the base branch with the agent and brief, in the background, running setup as normal', async () => {
  const m = await mountOrca({ results: { 'workspace.create': { workspaceId: 'identity:ws-fix', terminalId: 't-9' }, 'workspace.list': listedOn('fix/flaky-test-login-timeout-2') } })
  assert.deepEqual(await createFixAgentLauncher(m.orca).launch(req), ok({ workspaceId: 'identity:ws-fix', branch: 'fix/flaky-test-login-timeout-2', agentStarted: true }))
  // No setup, no open, no hostId.
  assert.deepEqual(m.host.callsOf('workspace.create'), [{ projectId: 'p-api', name: 'fix-flaky-test-login-timeout', baseBranch: 'main', agent: 'claude', prompt: 'Fix test_login_timeout.' }])
  assert.deepEqual(m.worker.refusals, [])
})

test('the branch Orca made is read back from the list; unknown when the list does not have it yet', async () => {
  const m = await mountOrca({ results: { 'workspace.create': { workspaceId: 'identity:ws-fix' }, 'workspace.list': { workspaces: [], truncated: false } } })
  assert.deepEqual(await createFixAgentLauncher(m.orca).launch(req), ok({ workspaceId: 'identity:ws-fix', branch: null, agentStarted: true }))
})

test('a list that does not answer leaves the branch unknown, not the launch failed', async () => {
  const m = await mountOrca({ results: { 'workspace.create': { workspaceId: 'identity:ws-fix' }, 'workspace.list': unavailable } })
  assert.deepEqual(await createFixAgentLauncher(m.orca).launch(req), ok({ workspaceId: 'identity:ws-fix', branch: null, agentStarted: true }))
})

test('an agent failure after the workspace exists is a partial success naming that workspace, with no second create', async () => {
  const failed = throwing('action_failed', 'agent failed to start; workspace was created: identity:ws-fix')
  const m = await mountOrca({ results: { 'workspace.create': failed, 'workspace.list': listedOn('fix/flaky-x') } })
  assert.deepEqual(await createFixAgentLauncher(m.orca).launch(req), ok({ workspaceId: 'identity:ws-fix', branch: 'fix/flaky-x', agentStarted: false }))
  assert.equal(m.host.callsOf('workspace.create').length, 1)
  assert.equal(m.host.callsOf('agent.launch').length, 0)
})

test("any other failure, a setup script included, is setup-failed with Orca's message cut to 300 characters", async () => {
  const failed = throwing('action_failed', `setup script exited with 1${'x'.repeat(500)}`)
  const m = await mountOrca({ results: { 'workspace.create': failed } })
  const result = await createFixAgentLauncher(m.orca).launch(req)
  assert.ok(!result.ok)
  assert.equal(result.refusal.code, 'setup-failed')
  assert.equal(result.refusal.detail?.length, 300)
})

test('a brief over the host limit is refused before any call', async () => {
  const m = await mountOrca({})
  assert.deepEqual(await createFixAgentLauncher(m.orca).launch({ ...req, brief: 'b'.repeat(4097) }), refuse('brief-too-long'))
  assert.equal(m.host.calls.length, 0)
})
