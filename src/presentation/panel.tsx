import {
  atom,
  Badge,
  Button,
  Callout,
  EmptyState,
  Heading,
  Input,
  List,
  ListItem,
  type OrcaNode,
  type PanelContext,
  type PluginRequestOptions,
  plugin,
  Row,
  read,
  Skeleton,
  Stack,
  set,
  shell,
  Text
} from 'orca'
import type { ActionResult, CheckRow, FixRequest, FixState, QueueRow, ReadyRow, RepositoryView, Snapshot, TestRow, TestsSection } from './protocol.ts'

type Connected = Extract<Snapshot, { status: 'connected' }>

const WORKER_UNREACHABLE = "Orca could not reach the plugin's worker."
/** The longest wait Orca allows: most presses end with a refresh, which runs `gh` for each workspace. */
const PRESS_OPTIONS: PluginRequestOptions = { timeoutMs: 120_000 }

/** What the worker last reported; null until it answers. */
const snapshot = atom<Snapshot | null>(null)
const loadFailed = atom(false)
/** Held in memory only, and dropped once the connection changes. */
const tokenDraft = atom('')
/** Why the last action was refused. */
const notice = atom<string | null>(null)

/** The name of the repository on show, if one is. */
function shownRepository(state: Snapshot | null): string | null {
  return state?.status === 'connected' && typeof state.repository === 'object' ? state.repository.name : null
}

/** What a press left behind belongs to the connection and the repository it was made on, so it goes when either changes. */
function show(next: Snapshot): void {
  const previous = read(snapshot)
  const connectionChanged = next.status !== previous?.status
  if (connectionChanged) set(tokenDraft, '')
  if (connectionChanged || shownRepository(next) !== shownRepository(previous)) set(notice, null)
  set(snapshot, next)
}

async function load(): Promise<void> {
  set(loadFailed, false)
  try {
    show(await plugin.request('state.get'))
  } catch {
    set(loadFailed, true)
  }
}

/** A request to the worker, sent with the options it is given. */
type Send = (options: PluginRequestOptions) => Promise<ActionResult>

/** Every press goes through here, so a refusal or an unreachable worker is shown and never thrown. */
async function act(send: Send): Promise<void> {
  set(notice, null)
  try {
    const result = await send(PRESS_OPTIONS)
    if (!result.ok) set(notice, result.message)
  } catch {
    set(notice, WORKER_UNREACHABLE)
  }
}

/** The connected screen arrives as a `state.changed` post. */
function connect(send: Send): Promise<void> {
  return act(async (options) => {
    const result = await send(options)
    if (result.ok) set(tokenDraft, '')
    return result
  })
}

const useCliLogin = () => connect((options) => plugin.request('connection.useCli', undefined, options))
const saveToken = (token: string) => connect((options) => plugin.request('connection.saveToken', { token }, options))

const queuePullRequest = (pullRequest: string) => act((options) => plugin.request('queue.add', { pullRequest }, options))
const dequeuePullRequest = (pullRequest: string) => act((options) => plugin.request('queue.remove', { pullRequest }, options))
const dismissDeparture = (pullRequest: string) => act((options) => plugin.request('departure.dismiss', { pullRequest }, options))
const showTests = (repository: string) => act((options) => plugin.request('backlog.select', { repository }, options))
const quarantine = ({ repository, testName }: TestRow) => act((options) => plugin.request('test.quarantine', { repository, testName }, options))
const dispatchFix = (request: FixRequest) => act((options) => plugin.request('fix.dispatch', request, options))
const openWorkspace = (workspaceId: string) => act((options) => plugin.request('fix.open', { workspaceId }, options))
const clearFix = (key: string) => act((options) => plugin.request('fix.clear', { key }, options))

/** Orca allows this only while the press is being handled, so it is called before anything else. */
async function openPullRequest(url: string): Promise<void> {
  const opened = shell.openExternal(url)
  set(notice, null)
  try {
    await opened
  } catch {
    set(notice, 'Orca could not open the pull request.')
  }
}

/** The worker takes `state.get` to mean the person has seen what it answers. */
function isSeenNow(next: Snapshot, ctx: PanelContext): boolean {
  return next.status === 'connected' && typeof next.repository === 'object' && next.repository.unseenDepartures > 0 && read(ctx.visible)
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('state.changed', (next) => {
      show(next)
      if (isSeenNow(next, ctx)) void load()
    })
  )
  void load()
}

function Placeholder(): OrcaNode {
  return <Skeleton lines={3} label="Loading" />
}

function Loading(): OrcaNode {
  if (!read(loadFailed)) return <Placeholder />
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

/** What the worker has to say, without what the notice of the last press says already. */
function Notes({ notes }: { notes: string[] }): OrcaNode {
  const said = read(notice)
  const untold = notes.filter((note) => note !== said)
  if (untold.length === 0) return null
  return (
    <Callout tone="warning">
      <Stack gap="xs">
        {untold.map((note) => (
          <Text>{note}</Text>
        ))}
      </Stack>
    </Callout>
  )
}

function NotConnected({ notes }: { notes: string[] }): OrcaNode {
  return (
    <Stack>
      <Notes notes={notes} />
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

type FixControlsProps = { rowKey: string; canFix: boolean; fix: FixState; request: FixRequest }

/**
 * Offers an agent for a failure, or says whether the one sent is on it. The buttons sit in a Row of its own because
 * Orca drops the `key` of an element a component returns at its root.
 */
function FixControls({ rowKey, canFix, fix, request }: FixControlsProps): OrcaNode {
  if (fix) {
    return (
      <Row wrap align="center">
        {fix.agentStarted ? <Badge tone="accent">agent working</Badge> : <Badge tone="warning">agent did not start</Badge>}
        <Button key={`open-ws:${rowKey}`} onPress={() => openWorkspace(fix.workspaceId)}>
          Open workspace
        </Button>
        <Button key={`clear:${rowKey}`} variant="ghost" onPress={() => clearFix(rowKey)}>
          Clear
        </Button>
      </Row>
    )
  }
  if (!canFix) return null
  return (
    <Row>
      <Button key={`fix:${rowKey}`} onPress={() => dispatchFix(request)}>
        Fix with agent
      </Button>
    </Row>
  )
}

/** `projectId` is the project of the row's pull request; null leaves the choice to the worker. */
function TestItem({ row, projectId }: { row: TestRow; projectId: string | null }): OrcaNode {
  const { repository, testName, testId } = row
  return (
    <ListItem title={testName}>
      <Row wrap align="center">
        <Text muted>{row.verdict}</Text>
        {row.canQuarantine && (
          <Button key={`quarantine:${row.key}`} onPress={() => quarantine(row)}>
            Quarantine
          </Button>
        )}
        {row.quarantined && <Badge>quarantined</Badge>}
        <FixControls rowKey={row.key} canFix={row.canFix} fix={row.fix} request={{ kind: 'test', repository, testName, testId, projectId }} />
      </Row>
    </ListItem>
  )
}

function CheckItem({ check, pullRequest, projectId }: { check: CheckRow; pullRequest: string; projectId: string | null }): OrcaNode {
  return (
    <ListItem title={check.name}>
      <FixControls rowKey={check.key} canFix={check.canFix} fix={check.fix} request={{ kind: 'check', pullRequest, checkName: check.name, projectId }} />
    </ListItem>
  )
}

function Failures({ row }: { row: QueueRow }): OrcaNode {
  const { key, projectId, tests, checks } = row
  if (tests.length === 0 && checks.length === 0) return null
  return (
    <List label={`Failures of #${row.number}`}>
      {tests.map((test) => (
        <TestItem row={test} projectId={projectId} />
      ))}
      {checks.map((check) => (
        <CheckItem check={check} pullRequest={key} projectId={projectId} />
      ))}
    </List>
  )
}

function QueueItem({ row }: { row: QueueRow }): OrcaNode {
  return (
    <ListItem title={`#${row.number} ${row.branch}`} description={row.summary}>
      <Row wrap align="center">
        {row.kind === 'queued' && (
          <Button key={`dequeue:${row.key}`} onPress={() => dequeuePullRequest(row.key)}>
            Dequeue
          </Button>
        )}
        {row.kind === 'left' && (
          <Button key={`requeue:${row.key}`} onPress={() => queuePullRequest(row.key)}>
            Requeue
          </Button>
        )}
        {row.kind === 'left' && (
          <Button key={`open-pr:${row.key}`} onPress={() => openPullRequest(row.url)}>
            Open PR
          </Button>
        )}
        {row.kind === 'left' && (
          <Button key={`dismiss:${row.key}`} variant="ghost" onPress={() => dismissDeparture(row.key)}>
            Dismiss
          </Button>
        )}
      </Row>
      <Failures row={row} />
    </ListItem>
  )
}

function QueueSection({ rows }: { rows: QueueRow[] }): OrcaNode {
  if (rows.length === 0) return null
  return (
    <Stack>
      <Heading level={2}>Queue</Heading>
      <List>
        {rows.map((row) => (
          <QueueItem key={row.key} row={row} />
        ))}
      </List>
    </Stack>
  )
}

function ReadySection({ rows }: { rows: ReadyRow[] }): OrcaNode {
  if (rows.length === 0) return null
  return (
    <Stack>
      <Heading level={2}>Ready to queue</Heading>
      <List>
        {rows.map((row) => (
          <ListItem key={row.key} title={`#${row.number} ${row.branch}`}>
            <Button key={`queue:${row.key}`} onPress={() => queuePullRequest(row.key)}>
              Queue
            </Button>
          </ListItem>
        ))}
      </List>
    </Stack>
  )
}

function TestsArea({ repository, section }: { repository: string; section: TestsSection }): OrcaNode {
  const { offersLoad, note, rows } = section
  return (
    <Stack>
      {!offersLoad && <Heading level={2}>Flaky and broken tests</Heading>}
      {note !== null && <Text muted>{note}</Text>}
      {offersLoad && <Button onPress={() => showTests(repository)}>Show flaky and broken tests</Button>}
      {rows.length > 0 && (
        <List>
          {rows.map((row) => (
            <TestItem row={row} projectId={null} />
          ))}
        </List>
      )}
    </Stack>
  )
}

function QueuePlaceholder({ kind }: { kind: RepositoryView['placeholder'] }): OrcaNode {
  switch (kind) {
    case 'loading':
      return <Placeholder />
    case 'nothing':
      return <EmptyState title="Nothing queued or ready" />
    case 'no-queue':
      return <EmptyState title="No Mergify queue" />
    case null:
      return null
  }
}

function Repository({ view }: { view: RepositoryView }): OrcaNode {
  const { name, queue, ready, placeholder, tests } = view
  return (
    <Stack gap="lg">
      <QueueSection rows={queue} />
      <ReadySection rows={ready} />
      <QueuePlaceholder kind={placeholder} />
      {tests && <TestsArea repository={name} section={tests} />}
    </Stack>
  )
}

function Overview({ state }: { state: Connected }): OrcaNode {
  const { notes, repository } = state
  return (
    <Stack gap="lg">
      {typeof repository === 'object' && <Heading level={1}>{repository.name}</Heading>}
      <Notice />
      <Notes notes={notes} />
      {repository === 'unknown' && notes.length === 0 && <Placeholder />}
      {repository === 'none' && <EmptyState title="No local GitHub repository in focus" />}
      {typeof repository === 'object' && <Repository view={repository} />}
    </Stack>
  )
}

export default function Panel(): OrcaNode {
  const current = read(snapshot)
  if (current === null) return <Loading />
  return current.status === 'disconnected' ? <NotConnected notes={current.notes} /> : <Overview state={current} />
}
