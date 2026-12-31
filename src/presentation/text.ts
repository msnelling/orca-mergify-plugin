/** On one line, and without the backquotes that would mark a command. */
export function flatten(text: string): string {
  return text.replaceAll('`', '').replace(/\s+/g, ' ').trim()
}

/** Says that it was cut when it was. */
export function cut(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`
}
