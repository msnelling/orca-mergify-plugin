import { assert, test } from 'orca/testing'
import { describeError } from './describe-error.ts'

test('an error is described by its kind and where it was thrown', () => {
  assert.match(describeError(new TypeError('boom')), /^TypeError at describe-error\.test\.\w+:\d+:\d+$/)
})

test('its message never shows, not even one that looks like a stack trace', () => {
  for (const message of ['mut_test_0000', 'x\n    at run (mut_test_0000.ts:1:1)']) assert.ok(!describeError(new Error(message)).includes('mut_'))
})

test('without a trace, or an error, only the kind is left', () => {
  assert.equal(describeError(Object.assign(new RangeError('boom'), { stack: undefined })), 'RangeError')
  assert.equal(describeError('mut_test_0000'), 'Error')
})
