import type { PluginRequests } from 'orca'
import type { TestFilter } from '../../domain/tracked-test.ts'
import type { Snapshot } from '../protocol.ts'

/** What of a repository is on show. */
export type Tab = 'queue' | 'tests'
/** What a button can ask for as it is: a token and a setting come from a field, and which browser opens a page is a setting. */
type RequestName = Exclude<keyof PluginRequests & string, 'state.get' | 'connection.saveToken' | 'settings.change' | 'pull-request.open'>
type InputOf<Name extends RequestName> = PluginRequests[Name] extends { input: infer Input } ? { input: Input } : { input?: undefined }
/** `subject` is what the press is about: a refusal is shown there. */
export type RequestPress = { [Name in RequestName]: { do: 'request'; name: Name; subject: string } & InputOf<Name> }[RequestName]
/** What a button does. It is drawn into the button as JSON. */
export type Press =
  | RequestPress
  | { do: 'open'; pullRequest: string; url: string }
  | { do: 'load' | 'paste-token' | 'retry-connect' | 'leave-connect' | 'all-tests' | 'show-settings' | 'hide-settings' }
  | { do: 'load-tests'; repository: string }
  | { do: 'show-tab'; tab: Tab }
  | { do: 'filter-tests'; filter: TestFilter }

export type PanelModel = {
  /** What the worker last reported; null until it answers. */
  snapshot: Snapshot | null
  /** The worker did not answer when the panel opened. */
  unreachable: boolean
  /** The token field is open. */
  pasting: boolean
  /** The token as typed: held in memory only, never drawn, and dropped once connected. */
  draft: string
  tab: Tab
  /** Null shows the broken and the flaky ones. */
  testFilter: TestFilter | null
  /** Every test is shown, not only the first few. */
  allTests: boolean
  settingsOpen: boolean
  /** What the worker has yet to answer: presses, as JSON, and changes of settings. */
  pending: ReadonlySet<string>
  refusal: { subject: string; message: string } | null
  /** The number of the pull request that has just merged. */
  merged: number | null
}

export const INITIAL: PanelModel = {
  snapshot: null,
  unreachable: false,
  pasting: false,
  draft: '',
  tab: 'queue',
  testFilter: null,
  allTests: false,
  settingsOpen: false,
  pending: new Set(),
  refusal: null,
  merged: null
}

/** Where a refusal to connect, or to disconnect, is shown. */
export const CONNECTION = 'connection'
export const TESTS = 'tests'
/** Where a refusal to change a setting is shown. */
export const settingSubject = (key: string) => `setting ${key}`
/** What tells the `nth` change made from other pending ones: a setting can be changed again before the last change is answered. */
export const settingChange = (key: string, nth: number) => `${settingSubject(key)} ${nth}`
export const isSettingPending = ({ pending }: PanelModel, key: string) => [...pending].some((change) => change.startsWith(`${settingSubject(key)} `))
