# Mergify plugin for Orca

## What it does

- Queues and dequeues the focused workspace's pull request with Mergify.
- Watches the merge queue for pull requests of your workspaces, and notifies you when one merges or
  leaves the queue unmerged.
- On a failed pull request, lets you requeue it, quarantine a failing test, or start an agent to fix
  it.
- Lists a repository's flaky and broken tests, with the same Quarantine and fix actions.

Quarantine and fix agents only ever run when you press for them.

The panel and the status bar follow the focused workspace and show its GitHub repository only: the
queue, the pull requests ready to join it and, once you press **Show flaky and broken tests**, the
tests. The other repositories are still watched and notified of. When a pull request of one of them
leaves the queue, the status bar names the repository, such as `web#409 left the queue`, until you
focus one of its workspaces with the panel open.

## Requirements

- Orca `>=1.4.259`.
- The [GitHub CLI](https://cli.github.com) (`gh`), logged in.
- A personal Mergify token, or the `mergify` CLI logged in.
- Local workspaces only: workspaces on SSH or paired hosts are not covered.

## Connecting

The Mergify panel offers two ways:

- **Use Mergify CLI login** takes the token from `mergify auth login`.
- **Paste a token** and press Save.

The token is kept in Orca's encrypted plugin secrets and is sent only to `api.mergify.com`. To remove
it, run the `Mergify: Disconnect` command.

## Layout

```
orca-plugin.json    manifest
src/domain          queue, test health and fix dispatch rules
src/application     use cases, written against ports
src/adapters        the Mergify API and the local CLIs
src/adapters/orca   the Orca host
src/presentation    presenter and panel
src/worker.ts       composition root
```

Dependencies point inwards: `domain` imports nothing outside itself, and `application` imports only
`domain`. Orca transpiles the sources when it loads them, so there is no build step.

## Develop

```sh
bun install
orca plugin types .        # writes the Orca typings the type-check needs to .orca/types/
bun run typecheck
bun run lint
bun run test
orca plugin validate .
orca plugin check .        # renders each panel scenario
orca plugin dev watch .    # loads this folder into Orca and prints its logs and reloads; Ctrl-C unloads it
```
