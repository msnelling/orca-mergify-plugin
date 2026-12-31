import { assert, test } from 'orca/testing'

import { BRIEF_LIMIT, canDispatch, composeBrief, type FixDispatch, type FixTarget, fixTargetKey, fixWorkspaceName, hasEnded, testSlug } from './fix-dispatch.ts'

const repo = { owner: 'acme', name: 'api' }
const t = { kind: 'test', repository: repo, testName: 'test_login_timeout', testId: 't-1' } as const
const c = { kind: 'check', pullRequest: { repository: repo, number: 409 }, checkName: 'build / lint' } as const
const d = (target: FixTarget): FixDispatch => ({
  key: fixTargetKey(target),
  target,
  workspaceId: 'identity:ws-fix',
  branch: 'fix/flaky-test-login-timeout',
  agentStarted: true,
  workspaceSeen: true
})

test('keys: a test by repository and name, a check by pull request and name', () => {
  assert.equal(fixTargetKey(t), 'test:acme/api:test_login_timeout')
  assert.equal(fixTargetKey({ ...t, testId: null }), 'test:acme/api:test_login_timeout')
  assert.equal(fixTargetKey(c), 'check:acme/api#409:build / lint')
})

test('no two agents at the same target', () => {
  assert.equal(canDispatch([], t), true)
  assert.equal(canDispatch([d(t)], t), false)
  assert.equal(canDispatch([d(t)], c), true)
  assert.equal(canDispatch([d(t)], { ...t, repository: { owner: 'acme', name: 'web' } }), true)
})

test('a record ends when its workspace is gone or Mergify calls the test healthy', () => {
  assert.equal(hasEnded(d(t), { workspaceListed: true, testHealthy: false }), false)
  assert.equal(hasEnded(d(t), { workspaceListed: false, testHealthy: false }), true)
  assert.equal(hasEnded(d(t), { workspaceListed: true, testHealthy: true }), true)
})

test('a workspace that was never seen in the list is not gone when it is absent from it', () => {
  const unseen = { ...d(t), workspaceSeen: false }
  assert.equal(hasEnded(unseen, { workspaceListed: false }), false)
  assert.equal(hasEnded(unseen, { workspaceListed: false, testHealthy: true }), true)
})

test('a fact that is not known ends nothing', () => {
  assert.equal(hasEnded(d(t), { workspaceListed: true }), false)
  assert.equal(hasEnded(d(t), { testHealthy: false }), false)
  assert.equal(hasEnded(d(t), { workspaceListed: false }), true)
  assert.equal(hasEnded(d(t), { testHealthy: true }), true)
})

test('slugs are lower-case, hyphenated, at most 40 characters, never empty', () => {
  assert.equal(testSlug('test_login_timeout'), 'test-login-timeout')
  assert.equal(testSlug('tests/auth/test_login.py::TestLogin::test_timeout[chrome 120]'), 'tests-auth-test-login-py-testlogin-test')
  assert.equal(testSlug('  ___  '), 'test')
  assert.equal(testSlug('x'.repeat(300)).length, 40)
  assert.equal(fixWorkspaceName(t), 'fix-flaky-test-login-timeout')
  assert.equal(fixWorkspaceName(c), 'fix-flaky-build-lint')
})

test('the brief for a test names it, relays the verdict and samples, and sets the rules', () => {
  const brief = composeBrief({
    target: t,
    defaultBranch: 'main',
    asDraft: false,
    verdict: { health: 'flaky', impact: 'high' },
    failures: [{ exceptionType: 'TimeoutError', message: 'login took 31s', count: 14 }]
  })
  for (const part of [
    'test_login_timeout',
    'acme/api',
    'flaky',
    'high impact',
    'TimeoutError',
    'login took 31s',
    '14',
    'root cause',
    'retries',
    'skip',
    'sleep',
    'repeated runs',
    'pull request',
    'main',
    'mergify'
  ])
    assert.ok(brief.includes(part), part)
})

test('the brief for a check names the pull request and the check', () => {
  const brief = composeBrief({ target: c, defaultBranch: 'main', asDraft: false, verdict: null, failures: [] })
  assert.ok(brief.includes('#409') && brief.includes('build / lint'))
  assert.ok(!brief.includes('Mergify classes it as'))
})

test('failure samples are listed most frequent first', () => {
  const brief = composeBrief({
    target: t,
    defaultBranch: 'main',
    asDraft: false,
    verdict: null,
    failures: [
      { exceptionType: 'RareError', message: 'once', count: 1 },
      { exceptionType: 'CommonError', message: 'often', count: 9 }
    ]
  })
  assert.ok(brief.includes('CommonError') && brief.indexOf('CommonError') < brief.indexOf('RareError'))
})

test('the brief says whether the pull request opens as a draft or ready for review, for a test and a check', () => {
  for (const target of [t, c]) {
    const brief = (asDraft: boolean) => composeBrief({ target, defaultBranch: 'main', asDraft, verdict: null, failures: [] })
    assert.ok(brief(true).includes('open a draft pull request when the fix is proven.'))
    assert.ok(brief(false).includes('open a pull request, ready for review, when the fix is proven.'))
    assert.ok(!brief(false).includes('draft'))
  }
})

test('the brief never exceeds the limit, however long the name or the samples', () => {
  const failures = Array.from({ length: 50 }, (_, i) => ({ exceptionType: `E${i}`, message: 'm'.repeat(2000), count: i }))
  const brief = composeBrief({
    target: { ...t, testName: 'n'.repeat(3000) },
    defaultBranch: 'main',
    asDraft: true,
    verdict: { health: 'broken', impact: null },
    failures
  })
  assert.ok(brief.length <= BRIEF_LIMIT)
  assert.ok(brief.includes('root cause') && brief.includes('open a draft pull request')) // the rules survive truncation
  assert.ok(brief.includes('E49') && !brief.includes('E0 ')) // the rarest samples are the ones dropped
})

test('composeBrief takes no credential', () => assert.equal(composeBrief.length, 1))
