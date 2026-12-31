// Pins what release-please relies on to raise the version in orca-plugin.json and nothing else.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { assert, test } from 'orca/testing'

const read = (name: string) => readFileSync(join(process.cwd(), name), 'utf8')

test('the manifest is written as release-please rewrites it, so that a release changes its version alone', () => {
  const text = read('orca-plugin.json')
  assert.equal(text, `${JSON.stringify(JSON.parse(text), undefined, 2)}\n`)
})

test('release-please counts from the version the manifest states', () => {
  assert.deepEqual(JSON.parse(read('.release-please-manifest.json')), { '.': JSON.parse(read('orca-plugin.json')).version })
})

test('release-please raises the version where the manifest states it', () => {
  assert.deepEqual(JSON.parse(read('release-please-config.json')).packages['.']['extra-files'], [{ type: 'json', path: 'orca-plugin.json', jsonpath: '$.version' }])
})
