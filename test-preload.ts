// Lets `bun test` load `orca/testing`, which only the installed Orca app supplies. Where the app keeps it is not
// documented, so an Orca update may move it: this is then the one place to change.
import { plugin } from 'bun'
import { existsSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'

const TESTING = '../../app.asar.unpacked/resources/plugins/declarative/orca-testing.mjs'

function testingModule(): string {
  const orca = Bun.which('orca')
  if (orca === null) throw new Error('The orca command was not found: it is needed to locate `orca/testing`.')
  const path = resolve(realpathSync(orca), TESTING)
  if (!existsSync(path)) throw new Error(`Orca no longer has \`orca/testing\` at ${path}. Correct the path in test-preload.ts; until then use \`orca plugin test .\`.`)
  return path
}

const path = testingModule()
plugin({
  name: 'orca-testing',
  setup: (build) => {
    build.onResolve({ filter: /^orca\/testing$/ }, () => ({ path }))
  }
})
