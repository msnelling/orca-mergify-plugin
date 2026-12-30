import { assert, test } from 'orca/testing'
import { ok } from '../application/ports.ts'
import { answered, type ExecScript, fakeExec } from './fake-exec.ts'
import { ProgramMissingError } from './node-exec.ts'
import { createOrcaBrowser } from './orca-browser.ts'

const PR = 'https://github.com/acme/api/pull/412'
const WORKSPACE = 'identity:ws-412'

async function openWith(urls: string[], over?: ExecScript) {
  const tabs = urls.map((url, index) => ({ browserPageId: `page-${index}`, url, title: '' }))
  const exec = fakeExec(over ?? ((_, args) => answered(args[2] === 'list' ? { ok: true, result: { tabs } } : { ok: true })))
  const result = await createOrcaBrowser({ execFile: exec }).openPullRequest(PR, WORKSPACE)
  return { result, did: exec.calls.filter(({ args }) => args[2] !== 'list').map(({ file, args }) => [file, ...args].join(' ')) }
}
const create = (split: string) => `orca browser tab create --url ${PR} --worktree ${WORKSPACE}${split} --focus --json`
const show = (page: string) => `orca browser tab switch --page ${page} --worktree ${WORKSPACE} --focus --json`

test('the first pull request opens in a pane of its own, whatever else is in the browser', async () => {
  assert.deepEqual(await openWith(['https://example.com/', 'https://github.com/acme/api/pulls', '']), { result: ok(undefined), did: [create(' --split right')] })
})

test('the next one joins the pane of the one that is open', async () => {
  assert.deepEqual(await openWith(['https://example.com/', 'https://github.com/acme/api/pull/4120']), { result: ok(undefined), did: [show('page-1'), create('')] })
})

test('one that is open already is shown, on whichever of its tabs it is', async () => {
  for (const url of [PR, `${PR}/files`, `${PR}#discussion_r1`, `${PR}?w=1`]) {
    assert.deepEqual(await openWith(['https://github.com/acme/api/pull/409', url]), { result: ok(undefined), did: [show('page-1')] })
  }
})

test('what cannot be done names the orca CLI, and nothing more is tried', async () => {
  const refused = (code: string) => ({ ok: false, refusal: { code, detail: null, program: 'orca' } })
  assert.deepEqual((await openWith([], () => ({ exitCode: 1, stdout: '', stderr: 'selector_not_found' }))).result, refused('unknown'))
  assert.deepEqual((await openWith([], () => answered('nonsense'))).result, refused('unexpected-response'))
  const missing = await openWith([], () => {
    throw new ProgramMissingError()
  })
  assert.deepEqual([missing.result, missing.did], [refused('cli-missing'), []])
})
