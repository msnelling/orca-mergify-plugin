import { assert, test } from 'orca/testing'
import { isNumber, isString, nullable, oneOf, optional, parseJson, shape } from './guards.ts'

type Row = { name: string; count?: number; note: string | null }
const isRow = shape<Row>({ name: isString, count: optional(isNumber), note: nullable(isString) })

test('only an optional field may be absent, and only a nullable one may be null', () => {
  assert.equal(isRow({ name: 'a', count: 1, note: 'b' }), true)
  assert.equal(isRow({ name: 'a', note: null }), true)
  for (const bad of [{ note: null }, { name: 'a' }, { name: 'a', note: null, count: null }, { name: 'a', note: null, count: '1' }]) assert.equal(isRow(bad), false)
})

test('a shape takes fields it does not know, and nothing that is not an object', () => {
  assert.equal(isRow({ name: 'a', note: null, extra: true }), true)
  for (const bad of [null, undefined, 'a', 7, [], [{ name: 'a', note: null }]]) assert.equal(isRow(bad), false)
})

test('oneOf takes its members only, not the names every object has', () => {
  const isSide = oneOf<'left' | 'right'>({ left: true, right: true })
  assert.deepEqual(['left', 'right', 'up', 'toString', null].map(isSide), [true, true, false, false, false])
})

test('text that is not JSON parses to undefined', () => {
  assert.deepEqual([parseJson('{"a":1}'), parseJson('null'), parseJson(''), parseJson('<html>')], [{ a: 1 }, null, undefined, undefined])
})
