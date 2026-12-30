import type { ExecFile, ExecResult } from './node-exec.ts'

export type ExecCall = { file: string; args: readonly string[]; options: { cwd?: string; timeoutMs: number } }
/** Returns what the program answered, or throws as `nodeExecFile` would reject. */
export type ExecScript = (file: string, args: readonly string[], options: ExecCall['options']) => ExecResult | Promise<ExecResult>

export function fakeExec(script: ExecScript): ExecFile & { calls: ExecCall[] } {
  const calls: ExecCall[] = []
  const exec: ExecFile = async (file, args, options) => {
    calls.push({ file, args, options })
    return script(file, args, options)
  }
  return Object.assign(exec, { calls })
}
