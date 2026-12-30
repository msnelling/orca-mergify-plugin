import { atom, Button, Callout, Input, type OrcaNode, type PanelContext, plugin, read, set, Skeleton, Stack, Text } from 'orca'
import type { ActionResult, Snapshot } from './protocol.ts'

const WORKER_UNREACHABLE = "Orca could not reach the plugin's worker."

/** What the worker last reported; null until it answers. */
const snapshot = atom<Snapshot | null>(null)
const loadFailed = atom(false)
/** Held in memory only, and dropped once Mergify is connected. */
const tokenDraft = atom('')
/** Why the last action was refused. */
const notice = atom<string | null>(null)

async function load(): Promise<void> {
  set(loadFailed, false)
  try {
    set(snapshot, await plugin.request('state.get'))
  } catch {
    set(loadFailed, true)
  }
}

/** Every press goes through here, so a refusal or an unreachable worker is shown and never thrown. */
async function act(run: () => Promise<ActionResult>): Promise<void> {
  set(notice, null)
  try {
    const result = await run()
    if (!result.ok) set(notice, result.message)
  } catch {
    set(notice, WORKER_UNREACHABLE)
  }
}

/** The connected screen arrives as a `state.changed` post. */
function connect(request: () => Promise<ActionResult>): Promise<void> {
  return act(async () => {
    const result = await request()
    if (result.ok) set(tokenDraft, '')
    return result
  })
}

const useCliLogin = () => connect(() => plugin.request('connection.useCli'))
const saveToken = (token: string) => connect(() => plugin.request('connection.saveToken', { token }))

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('state.changed', (next) => set(snapshot, next)))
  void load()
}

function Loading(): OrcaNode {
  if (!read(loadFailed)) return <Skeleton lines={3} label="Loading" />
  return (
    <Stack>
      <Callout tone="danger">{WORKER_UNREACHABLE}</Callout>
      <Button onPress={load}>Retry</Button>
    </Stack>
  )
}

function Notice(): OrcaNode {
  const message = read(notice)
  return message === null ? null : <Callout tone="danger">{message}</Callout>
}

function NotConnected(): OrcaNode {
  return (
    <Stack>
      <Button onPress={useCliLogin}>Use Mergify CLI login</Button>
      <Text muted>or paste a token</Text>
      <Input
        label="Mergify token"
        labelHidden
        type="password"
        value={read(tokenDraft)}
        onChange={(value) => set(tokenDraft, value)}
        onSubmit={saveToken}
      />
      <Button onPress={() => saveToken(read(tokenDraft))}>Save</Button>
      <Notice />
    </Stack>
  )
}

export default function Panel(): OrcaNode {
  const current = read(snapshot)
  if (current === null) return <Loading />
  return current.status === 'disconnected' ? <NotConnected /> : null
}
