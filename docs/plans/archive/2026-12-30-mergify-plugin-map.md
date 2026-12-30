# Integration map: Mergify plugin

Repo root (Orca 1.4.327, host API 1.10). Design: `docs/plans/2026-12-30-mergify-plugin-design.md`. The repo holds only a counter scaffold, so there is no domain, adapter, HTTP or subprocess code to reuse. These facts come from the area readings; I did not re-check them.

## 1. Scaffold idioms to carry over
- **Worker** (`src/worker.ts`): `export default function activate(orca)` with synchronous registration, `import type` from `orca/worker`, `panels.handle` plus `panels.post`, and type-guarded storage reads.
- **Protocol** (`src/protocol.ts`): `declare module 'orca' { PluginRequests; PluginPanelEvents }`. The file must stay a module (`export {}` or an `export type`). Nothing imports it at runtime; tsconfig `include: ['src']` picks it up.
- **Panel** (`src/panel.tsx`): one atom that is `null` until the worker answers, and `setup(ctx)` that pushes `plugin.on` into `ctx.subscriptions` and then calls `plugin.request`. No hooks or DOM. It has no error handling, which the rewrite needs.
- **Tests**: beside the source, from `orca/testing`, asserting `refusals`, `errors` and `warnings` are `[]`, with no sleeps.
- **CLAUDE.md**: test-first, Clean Architecture, no lint or CI, Conventional Commits.

## 2. Layout and composition
**Integration points**
- `src/worker.ts` stays `main`. Add `wire(orca, edge)` and keep the default `activate` calling it with the real fetch, execFile and clock. A named `activate` is never called.
- Tests inject fakes with `mountWorker({ default: orca => wire(orca, fakeEdge), deactivate }, { host })`.
- Clear timers in `export function deactivate()` (2 s limit).
- The panel entry can move to `src/presentation/panel.tsx` (verified with validate, test and check), so the design's fallback is not needed. `dev watch` was not tried live.
- `panel.check.ts` **must** move beside the entry; a check file left elsewhere is silently ignored.
- `orca plugin validate` does **not** prove the entry's imports load. Use `check` and `test`.

**Files to touch**
- Change: `orca-plugin.json`, `src/worker.ts`, `src/worker.test.ts`, `README.md`, `CLAUDE.md` (both name old paths).
- Move and rewrite: `src/{protocol.ts, panel.tsx, panel.test.tsx, panel.check.ts}` to `src/presentation/`.
- New: `src/presentation/presenter.ts`; `src/domain/{queue, test-health, fix-dispatch}.ts`; `src/application/{ports, connection, watch-queue, queue-pull-request, test-backlog}.ts`; `src/adapters/{mergify-http, local-cli}.ts`; `src/adapters/orca/{workspaces, fix-agent-launcher, tracking-store, credentials, notifier, status-bar}.ts`; tests beside each.
- Possibly an ambient `.d.ts` or `package.json` for Node types (see section 8).

**Import rules**
- Panel: only `orca`, `orca/*` and relative files. No bare npm packages.
- `orca/worker` is type-only. Use explicit `.ts` extensions in the worker import graph (the real loader's extensionless behaviour is unconfirmed).
- Design rule: the panel imports only `protocol.ts`, never domain types.

## 3. Manifest
- **Floor**: `engines.orca` `>=1.4.259` (needed for `workspace:create`; the validator enforces it).
- **Capabilities**: `storage:own`, `secrets:own`, `settings:own`, `workspace:read`, `workspace:write`, `workspace:create`, `agent:launch`, `notifications:show`. `agent:read` is not needed. `statusBar.update` needs none.
- **Contributes**:
  - `commands` with `{id, title, when}` and no `action`; Queue and Dequeue use `when:'workspace'`.
  - `statusBarItems` with `{id, text?, icon:'branch', tone?, tooltip?, command?}`.
  - `settings`: agent as an enum string; intervals as integers with min and max.
  - `events`: `workspace.created`, `removed`, `changed`.
- Unknown keys are refused. Changing capabilities or commands asks the user to approve again.

## 4. Orca host calls (adapters)
| Call | Notes |
|---|---|
| `workspace.list` | `{id, kind, name, projectId, path, branch\|null, hostId\|null}` plus `truncated`; 500-row cap; `refs/heads/` stripped |
| `project.list` | `{id, name, kind, hostId, path, hidden?}`; source of project paths and `projectId` |
| `workspace.readContext` | `{workspaceId?, branch, displayName, terminals}\|null`; no path or hostId, so join to list rows |
| `workspace.create` | `{projectId, hostId?, name?, baseBranch?, agent?, prompt?, setup?:'skip', open?}` to `{workspaceId, terminalId?}` |
| `workspace.open`, `agent.launch` | accept the list id |
| `notifications.show` | returns `{delivered:false}` when notifications are off |
| `statusBar.update` | a `host.call`, not an `orca.statusBar` object; tones are neutral/accent/success/warning/**danger**; lost on Orca restart |

- Use the `orca.storage`, `orca.secrets` and `orca.settings` facades, and the platform types instead of redeclaring them.
- Params are strict (unknown field gives `invalid_params`), so never spread domain objects into a call.
- **Workspace ids**:
  - The *list id* (may be `identity:...`) is used by list rows, `readContext`, `workspace.changed`, events' `workspaceListId`, and the `create` result.
  - Events' `workspaceId` is the *raw* id. End a fix dispatch by comparing `workspaceListId`, and reconcile against `list` for missed events.
  - Test fixtures must use different values for the two.
  - This comes from the app's minified code; confirm it live.
- Local only: `hostId === 'local' || null`. Filter before running git or gh.
- **Fix agent**:
  - `prompt` is at most 4096 characters.
  - The branch name is derived by Orca (prefix, suffix), so read it back from `list`.
  - Setup scripts can fail the call until `setup:'skip'` is passed.
  - An agent failure after creation rejects with `...workspace was created: <id>`, so a blind retry makes a duplicate.
  - The panel request needs a `timeoutMs` above the 30 s default (max 120 s).

## 5. Commands, status bar, panel-shown
- A command handler gets only `(args, {signal})`. Resolve focus with `readContext` inside it.
- A command's return value is **not shown** from the palette, status bar or keybinding (only Settings > Plugins). This contradicts the platform docs. Report outcomes with `notifications.show` and/or panel state, and return normally rather than throwing.
- Pressing a status bar item only runs a plugin command. **No host method opens a plugin panel.**
- There is no panel-shown worker event and no way to subscribe to `ctx.visible`.
  - A components panel is closed when hidden, so `setup` reruns on each show; make that request the "shown" signal.
  - For posts arriving while it is open, `read(ctx.visible)` in the `state.changed` handler.
  - Not verified in the running app.
- Answer `state.get` from cached or stored state and post updates afterwards.

## 6. Panel UI and tests
**Reuse**
- Components: `ListItem` without `onPress` holding a `Row` of Buttons (Table cannot hold buttons); `Select` for the repo; `Input type="password"` with `onSubmit`; `Callout`, `EmptyState`, `Collapsible`, `RelativeTime`, `Skeleton`, `Spinner`.
- Open PR: `shell.openExternal` or `Link`, called first thing in the press handler.
- Test kit: `mockHost`, `mount`, `mountWorker`, `hostError`, `defineCheck`; `worker.command/emit/posts/logs`; `host.callsOf/respond/data`; `view.press/type/select/toggle/post/setVisible`; `orca plugin shot --scenario`.
- Share fixture snapshots between `panel.test.tsx` and `panel.check.ts`, stubbing `requests: {'state.get': ...}`.

**Gotchas**
- A worker `post` does not reach a panel mounted on the same mockHost; call `view.post` yourself.
- `press` with several matches silently takes the first; give repeated buttons unique `key`s.
- A `ListItem` with `onPress` containing a Button refuses the whole render.
- An uncaught `plugin.request` rejection fails `check`; a request that never resolves crashes it.
- `mount` with `setup` waits for pending requests. Use `mount(panel.default)` for loading state.
- `set` during render throws. Never persist the token in an atom.
- Limits: answers 1 MiB; posts 256 KiB and 200 per 10 s; 5000 nodes.
- Mock host: no default for `workspace.list/create/open` or `agent.launch` (`unavailable`); accepts unknown status bar ids; do not rely on manifest setting defaults.
- Only domain refusals returned as typed results keep their reason; non-host error codes become `action_failed`.

## 7. Mergify REST (`src/adapters/mergify-http.ts`)
Base `https://api.mergify.com/v1`, Bearer token, spec at `/v1/openapi.json`. Errors are `{detail, error_code?, documentation_url?}`; branch on `error_code` first, and tolerate unknown values. Pagination uses the `Link` header, so the fetch wrapper must expose headers.

- **Queue**, under `/repos/{o}/{r}/merge-queue`:
  - `status?branch=`: batches, waiting PRs, mode, pause; no position per entry.
  - `pull/{n}`: position and checks; 404 `PULL_REQUEST_NOT_QUEUED` is normal.
  - `POST pull/{n}/queue`: 202 and asynchronous; pending requests are absent from status.
  - `POST pull/{n}/dequeue`: 204.
  - `pause`: **not** `/queue/pause`.
- **Departures**: `/repos/{o}/{r}/logs?event_type=action.queue.leave`. Pass `received_from` explicitly (the default window is 1 day). Metadata has `merged`, `dequeue_code`, `reason` (markdown), `batch_id|null`, `unsuccessful_checks`.
- **Test Engine**, under `/ci/{o}/repositories/{r}`:
  - Backlog: `search/tests?health_status=flaky&health_status=broken`, **not** `test-states`. One row per test/pipeline/job, so group by `test_id`.
  - Quarantine: `POST test-states {state, test_name, reason, unquarantine_when_healthy:true}`. Errors: 402 feature, 403 role, 409 overlap.
  - Brief: `tests/{id}/failures[/{failure_id}]`.
  - Failed test names: `test-selection/batches/{batch_id}/failure-first`, then `search/tests?test_name=`.
- No `confidence` field exists anywhere.

## 8. Local CLIs (`src/adapters/local-cli.ts`, injected execFile)
- `gh pr view [branch] --json number,state,isDraft,headRefName,baseRefName,url`. It also returns closed and merged PRs. "No PR" is exit 1, told apart only by stderr; exit 4 is auth.
- `gh repo view --json nameWithOwner,defaultBranchRef`, or `git remote get-url origin`. `defaultBranchRef.name` can be empty. Pick one source of repo identity (forks).
- `mergify auth token --api-url https://api.mergify.com`: bare token on stdout. `MERGIFY_TOKEN` overrides the stored login. Never log stdout or the execFile error object.
- `tsc` **cannot resolve `node:child_process` or `process`** (no `@types/node`, no package.json).
- `.orca/types` is generated (`orca plugin types .`).
- `orca plugin test .` always runs every test.