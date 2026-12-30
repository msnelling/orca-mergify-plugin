/** A frame of a stack trace, such as `    at run (file:///plugin/src/worker.ts:12:3)`: the file's name and the place in it. */
const FRAME = /^\s+at .*?([\w.-]+\.[cm]?[jt]sx?:\d+:\d+)\)?$/m

/** What of an error can be logged: its kind, and where it was thrown. Never its message, which may hold the token. */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return 'Error'
  // The trace repeats the message above its frames.
  const frames = (error.stack ?? '').replace(error.message, '')
  const place = FRAME.exec(frames)?.[1]
  return place ? `${error.name} at ${place}` : error.name
}
