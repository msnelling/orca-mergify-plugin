// The settings orca-plugin.json declares, which Orca also shows on its own page. Their values read as they do there.

export const BROWSERS = ['system browser', 'orca browser'] as const
export const PULL_REQUESTS_FROM = ['just me', 'everyone'] as const
export const AGENTS = ['claude', 'codex', 'gemini', 'opencode', 'cursor', 'copilot'] as const
export const FIX_PULL_REQUESTS = ['ready for review', 'draft'] as const
/** How often to poll, in seconds: while a pull request is queued, and otherwise. */
export const POLLS = {
  activePollSeconds: { fallback: 30, minimum: 10, maximum: 600 },
  idlePollSeconds: { fallback: 300, minimum: 60, maximum: 3600 }
} as const

export type PluginSettings = {
  openPullRequestsIn: (typeof BROWSERS)[number]
  showPullRequestsFrom: (typeof PULL_REQUESTS_FROM)[number]
  fixAgent: (typeof AGENTS)[number]
  fixPullRequestsAs: (typeof FIX_PULL_REQUESTS)[number]
  activePollSeconds: number
  idlePollSeconds: number
}

/** The first of the options is the default. */
function choice<Option extends string>(value: unknown, options: readonly [Option, ...Option[]]): Option {
  return options.find((option) => option === value) ?? options[0]
}

function seconds(value: unknown, { fallback, minimum, maximum }: { fallback: number; minimum: number; maximum: number }): number {
  return typeof value === 'number' ? Math.min(Math.max(value, minimum), maximum) : fallback
}

/** What is stored, with the default in place of what is not, or is not a value the setting can have. */
export function settingsFrom(stored: Record<string, unknown>): PluginSettings {
  return {
    openPullRequestsIn: choice(stored.openPullRequestsIn, BROWSERS),
    showPullRequestsFrom: choice(stored.showPullRequestsFrom, PULL_REQUESTS_FROM),
    fixAgent: choice(stored.fixAgent, AGENTS),
    fixPullRequestsAs: choice(stored.fixPullRequestsAs, FIX_PULL_REQUESTS),
    activePollSeconds: seconds(stored.activePollSeconds, POLLS.activePollSeconds),
    idlePollSeconds: seconds(stored.idlePollSeconds, POLLS.idlePollSeconds)
  }
}

export const DEFAULT_SETTINGS = settingsFrom({})
