/// <reference lib="es2023.array" />
/** What a test is called, the file it is in, and what stands between the two, as far as its name tells. */
export type TestName = { short: string; file: string | null; group: string | null }

const STEP = ' > '
const SCOPE = '::'
const FILE = /^\S+\.[a-z]{1,4}$/

/** Splits only outside brackets, which hold what a test is run with. */
function splitOutside(name: string, separator: string): string[] {
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let at = 0; at < name.length; at += 1) {
    if (name[at] === '[') depth += 1
    else if (name[at] === ']') depth = Math.max(0, depth - 1)
    else if (depth === 0 && name.startsWith(separator, at)) {
      parts.push(name.slice(start, at))
      start = at + separator.length
      at = start - 1
    }
  }
  return [...parts, name.slice(start)]
}

export function readTestName(name: string): TestName {
  const steps = splitOutside(name, STEP)
  const parts = (steps.length > 1 ? steps : splitOutside(name, SCOPE)).map((part) => part.trim()).filter((part) => part !== '')
  const short = parts.pop() ?? name
  const fileAt = parts.findLastIndex((part) => FILE.test(part))
  const group = parts.slice(fileAt + 1).join(STEP)
  return { short, file: parts[fileAt]?.split('/').at(-1) ?? null, group: group === '' ? null : group }
}
