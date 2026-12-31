import { ok, type Refusal, type RefusalCode, type Result } from '../application/ports.ts'
import { type ExecFile, type ExecResult, ExecTimeoutError, ProgramMissingError } from './node-exec.ts'

const TIMEOUT_MS = 15_000

export type Program = NonNullable<Refusal['program']>

/** Names the program only: its output and its error may hold a token. */
export function refusedBy(program: Program, code: RefusalCode): Result<never> {
  return { ok: false, refusal: { code, detail: null, program } }
}

/** Runs a command line tool; how it exits is for the caller to judge. */
export function programRunner(execFile: ExecFile) {
  return async (program: Program, args: readonly string[], options: { cwd?: string } = {}): Promise<Result<ExecResult>> => {
    try {
      return ok(await execFile(program, args, { ...options, timeoutMs: TIMEOUT_MS }))
    } catch (error) {
      if (error instanceof ProgramMissingError) return refusedBy(program, 'cli-missing')
      if (error instanceof ExecTimeoutError) return refusedBy(program, 'unavailable')
      return refusedBy(program, 'unknown')
    }
  }
}
