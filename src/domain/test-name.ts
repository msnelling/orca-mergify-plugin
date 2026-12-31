/// <reference lib="es2023.array" />
/** What a test is called, the file it is in, and what stands between the two, as far as its name tells. */
export type TestName = { short: string; file: string | null; group: string | null }

const STEP = ' > '
/** Not one inside brackets, which hold what a test is run with. */
const SCOPE = /::(?![^[]*\])/
const FILE = /^\S+\.[a-z]{1,4}$/

export function readTestName(name: string): TestName {
  const parts = name.split(name.includes(STEP) ? STEP : SCOPE).map((part) => part.trim()).filter((part) => part !== '')
  const short = parts.pop() ?? name
  const fileAt = parts.findLastIndex((part) => FILE.test(part))
  const group = parts.slice(fileAt + 1).join(STEP)
  return { short, file: parts[fileAt]?.split('/').at(-1) ?? null, group: group === '' ? null : group }
}
