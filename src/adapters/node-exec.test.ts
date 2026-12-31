import process from 'node:process'
import { assert, test } from 'orca/testing'
import { ExecTimeoutError, nodeExecFile, ProgramMissingError } from './node-exec.ts'

const node = process.execPath
const FAILED = 'the program could not be run'

/** Everything a caller could read off a rejection, to prove it carries no child output. */
const exposed = (error: unknown) =>
  JSON.stringify({ ...(error as Error), message: (error as Error).message })

test('resolves with the exit code and both streams, without a shell', async () => {
  const r = await nodeExecFile(
    node,
    ['-e', 'process.stdout.write("out");process.stderr.write("err");process.exit(3)'],
    { timeoutMs: 5000 }
  )
  assert.deepEqual(r, { exitCode: 3, stdout: 'out', stderr: 'err' })
})

test('takes an output of several megabytes, as a long list of pull requests has', async () => {
  const r = await nodeExecFile(node, ['-e', 'process.stdout.write("x".repeat(4 * 1024 * 1024))'], { timeoutMs: 5000 })
  assert.equal(r.stdout.length, 4 * 1024 * 1024)
})

test('runs in the given directory', async () => {
  const r = await nodeExecFile(node, ['-e', 'process.stdout.write(process.cwd())'], {
    cwd: '/',
    timeoutMs: 5000
  })
  assert.equal(r.stdout, '/')
})

test('rejects with ProgramMissingError when the program does not exist', async () => {
  await assert.rejects(
    nodeExecFile('no-such-program-for-orca-mergify', [], { timeoutMs: 5000 }),
    (e) => e instanceof ProgramMissingError
  )
})

test('does not blame the program when the directory is what is missing', async () => {
  await assert.rejects(
    nodeExecFile(node, ['-e', ''], { cwd: '/work/no-such-workspace', timeoutMs: 5000 }),
    (e) => !(e instanceof ProgramMissingError) && (e as Error).message === FAILED
  )
})

test('rejects with ExecTimeoutError, carrying no output, when the program outlives the timeout', async () => {
  await assert.rejects(
    nodeExecFile(
      node,
      ['-e', 'process.stdout.write("mut_test_0000");setTimeout(()=>{},10000)'],
      { timeoutMs: 200 }
    ),
    (e) => e instanceof ExecTimeoutError && !exposed(e).includes('mut_test_0000')
  )
})

test('enforces the timeout on a program that ignores SIGTERM', async () => {
  const started = Date.now()
  await assert.rejects(
    nodeExecFile(node, ['-e', 'process.on("SIGTERM",()=>{});setTimeout(()=>{},4000)'], {
      timeoutMs: 500
    }),
    (e) => e instanceof ExecTimeoutError
  )
  assert.ok(Date.now() - started < 3000)
})

test('rejects, carrying no output, when the output outgrows the buffer', async () => {
  await assert.rejects(
    nodeExecFile(node, ['-e', 'process.stdout.write("mut_test_0000".repeat(1500000))'], {
      timeoutMs: 5000
    }),
    (e) => (e as Error).message === FAILED && !exposed(e).includes('mut_test_0000')
  )
})

/** What Node adds to an error of a child process. */
const TELLTALE = ['code', 'errno', 'syscall', 'path', 'spawnargs', 'cmd', 'killed', 'signal', 'stdout', 'stderr', 'cause']

/** The fixed error and nothing of the call, not even as a hidden property. Bun adds where in the source it was made. */
const isSanitised = (error: unknown) => {
  assert.equal(exposed(error), JSON.stringify({ message: FAILED }))
  assert.deepEqual(Object.getOwnPropertyNames(error).filter((name) => TELLTALE.includes(name)), [])
  assert.ok(!(error as Error).stack?.includes('mut_test_0000'))
  return true
}

test('rejects, carrying no argument, when an argument holds a null byte', async () => {
  await assert.rejects(nodeExecFile(node, ['mut_test_0000\0'], { timeoutMs: 5000 }), isSanitised)
})

test('rejects, carrying no code or path, when the directory is a file', async () => {
  await assert.rejects(
    nodeExecFile(node, ['-e', ''], { cwd: process.execPath, timeoutMs: 5000 }),
    isSanitised
  )
})
