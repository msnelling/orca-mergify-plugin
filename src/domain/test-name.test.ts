import { assert, test } from 'orca/testing'
import { readTestName } from './test-name.ts'

for (const [name, expected] of [
  ['[parallel-safe] > tests/e2e/audit-log.spec.ts > Audit-log row activation > opens the details', { short: 'opens the details', file: 'audit-log.spec.ts', group: 'Audit-log row activation' }],
  ['tests/auth/test_login.py::TestLogin::test_timeout[chrome 120]', { short: 'test_timeout[chrome 120]', file: 'test_login.py', group: 'TestLogin' }],
  ['tests/array.test.ts > Array.map > maps', { short: 'maps', file: 'array.test.ts', group: 'Array.map' }],
  ['cart.test.ts > Cart > totals > include the late fee', { short: 'include the late fee', file: 'cart.test.ts', group: 'Cart > totals' }],
  ['com.acme.LoginTest::times out', { short: 'times out', file: null, group: 'com.acme.LoginTest' }],
  ['test_login_timeout', { short: 'test_login_timeout', file: null, group: null }],
  ['test_x[a::b]', { short: 'test_x[a::b]', file: null, group: null }],
  ['tests/test_cmp.py::test_compare[1 > 0]', { short: 'test_compare[1 > 0]', file: 'test_cmp.py', group: null }],
  ['test_x[a::b[0]]', { short: 'test_x[a::b[0]]', file: null, group: null }],
  ['a.spec.ts > reads [x > y] > twice', { short: 'twice', file: 'a.spec.ts', group: 'reads [x > y]' }],
  ['a.spec.ts > closes ] > twice', { short: 'twice', file: 'a.spec.ts', group: 'closes ]' }],
  ['a.spec.ts > ', { short: 'a.spec.ts', file: null, group: null }],
  [' > ', { short: ' > ', file: null, group: null }]
] as const) {
  test(`the name ${name}`, () => assert.deepEqual(readTestName(name), expected))
}
