import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'

export type ExecResult = { exitCode: number; stdout: string; stderr: string }
export type ExecFile = (
  file: string,
  args: readonly string[],
  options: { cwd?: string; timeoutMs: number }
) => Promise<ExecResult>

// The errors carry a fixed message and nothing from the child: its output or
// arguments may hold a token.
export class ProgramMissingError extends Error {
  constructor() {
    super('the program is not installed')
  }
}
export class ExecTimeoutError extends Error {
  constructor() {
    super('the program timed out')
  }
}

/** A long list of pull requests with all of their checks takes a few megabytes. */
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024

const launchFailed = () => new Error('the program could not be run')

export const nodeExecFile: ExecFile = (file, args, { cwd, timeoutMs }) =>
  new Promise((resolve, reject) => {
    // execFile throws some failures rather than passing them to the callback,
    // and Node's message may repeat an argument.
    try {
      execFile(
        file,
        args,
        {
          cwd,
          timeout: timeoutMs,
          // A program may ignore SIGTERM and so outlive its deadline.
          killSignal: 'SIGKILL',
          maxBuffer: MAX_OUTPUT_BYTES,
          windowsHide: true
        },
        (error, stdout, stderr) => {
          if (!error) {
            resolve({ exitCode: 0, stdout, stderr })
          } else if (error.code === 'ENOENT' && (cwd === undefined || existsSync(cwd))) {
            // Spawning into a missing directory reports ENOENT too.
            reject(new ProgramMissingError())
          } else if (error.killed && typeof error.code !== 'string') {
            // A string code means Node killed the child for another reason.
            reject(new ExecTimeoutError())
          } else if (typeof error.code === 'number') {
            resolve({ exitCode: error.code, stdout, stderr })
          } else {
            reject(launchFailed())
          }
        }
      )
    } catch {
      reject(launchFailed())
    }
  })
