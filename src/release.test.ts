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
