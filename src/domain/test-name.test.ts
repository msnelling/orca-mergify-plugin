import { assert, test } from 'orca/testing'
import { readTestName } from './test-name.ts'

for (const [name, expected] of [
  ['[parallel-safe] > tests/e2e/audit-log.spec.ts > Audit-log row activation > opens the details', { short: 'opens the details', file: 'audit-log.spec.ts', group: 'Audit-log row activation' }],
  ['tests/auth/test_login.py::TestLogin::test_timeout[chrome 120]', { short: 'test_timeout[chrome 120]', file: 'test_login.py', group: 'TestLogin' }],
  ['cart.test.ts > Cart > totals > include the late fee', { short: 'include the late fee', file: 'cart.test.ts', group: 'Cart > totals' }],
  ['com.acme.LoginTest::times out', { short: 'times out', file: null, group: 'com.acme.LoginTest' }],
  ['test_login_timeout', { short: 'test_login_timeout', file: null, group: null }],
  ['test_x[a::b]', { short: 'test_x[a::b]', file: null, group: null }],
  ['a.spec.ts > ', { short: 'a.spec.ts', file: null, group: null }],
  [' > ', { short: ' > ', file: null, group: null }]
] as const) {
  test(`the name ${name}`, () => assert.deepEqual(readTestName(name), expected))
}
