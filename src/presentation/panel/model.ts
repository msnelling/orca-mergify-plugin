import type { PluginRequests } from 'orca'
import type { Snapshot } from '../protocol.ts'

/** The token is only ever typed, so a press never carries it. */
type RequestName = Exclude<keyof PluginRequests & string, 'state.get' | 'connection.saveToken'>
type InputOf<Name extends RequestName> = PluginRequests[Name] extends { input: infer Input } ? { input: Input } : { input?: undefined }
/** `subject` is what the press is about: a refusal is shown there. */
export type RequestPress = { [Name in RequestName]: { do: 'request'; name: Name; subject: string } & InputOf<Name> }[RequestName]
/** What a button does. It is drawn into the button as JSON. */
export type Press =
  | RequestPress
  | { do: 'open'; url: string; subject: string }
  | { do: 'load' | 'paste-token' | 'retry-connect' | 'leave-connect' | 'hide-tests' }
  | { do: 'show-tests'; repository: string }

export type PanelModel = {
  /** What the worker last reported; null until it answers. */
  snapshot: Snapshot | null
  /** The worker did not answer when the panel opened. */
  unreachable: boolean
  /** The token field is open. */
  pasting: boolean
  /** The token as typed: held in memory only, never drawn, and dropped once connected. */
  draft: string
  testsOpen: boolean
  /** The presses, as JSON, that the worker has yet to answer. */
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
  testsOpen: false,
  pending: new Set(),
  refusal: null,
  merged: null
}

/** Where a refusal to connect, or to disconnect, is shown. */
export const CONNECTION = 'connection'
export const TESTS = 'tests'
