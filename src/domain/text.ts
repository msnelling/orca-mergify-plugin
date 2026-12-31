/** On one line, and without the backquotes that would mark a command or end a quotation. */
export function flatten(text: string): string {
  return text.replaceAll('`', '').replace(/\s+/g, ' ').trim()
}
