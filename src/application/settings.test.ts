import { assert, test } from 'orca/testing'
import { DEFAULT_SETTINGS, settingsFrom } from './settings.ts'

test('defaults apply to what is not set, or is of the wrong type or not on offer', () => {
  assert.deepEqual(DEFAULT_SETTINGS, { openPullRequestsIn: 'system browser', showPullRequestsFrom: 'just me', fixAgent: 'claude', fixPullRequestsAs: 'ready for review', activePollSeconds: 30, idlePollSeconds: 300 })
  assert.deepEqual(settingsFrom({ openPullRequestsIn: 'lynx', showPullRequestsFrom: 'nobody', fixAgent: 7, fixPullRequestsAs: 'closed', activePollSeconds: 'fast', idlePollSeconds: null }), DEFAULT_SETTINGS)
})

test('set values are taken, and seconds kept within their bounds', () => {
  const set = { openPullRequestsIn: 'orca browser', showPullRequestsFrom: 'everyone', fixAgent: 'codex', fixPullRequestsAs: 'draft', activePollSeconds: 45, idlePollSeconds: 900 }
  assert.deepEqual(settingsFrom(set), set)
  const { activePollSeconds, idlePollSeconds } = settingsFrom({ activePollSeconds: 1, idlePollSeconds: 999_999 })
  assert.deepEqual([activePollSeconds, idlePollSeconds], [10, 3600])
})
