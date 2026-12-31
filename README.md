# Mergify plugin for Orca

## What it does

- Queues and dequeues the focused workspace's pull request with Mergify. It says which pull requests are
  ready for the queue; one that is not can be queued all the same, and joins once it meets the
  conditions of the queue. Drafts are not queued.
- Watches the merge queue for your pull requests, which are those you opened and those checked out in
  your workspaces, and notifies you when one merges or leaves the queue unmerged.
- Opens a pull request when you press its name, in your default browser or in a pane in Orca.
- On a failed pull request, lets you requeue it, quarantine a failing test, or start an agent to fix
  it.
- Lists a repository's flaky and broken tests, with the same Quarantine and fix actions.

Quarantine and fix agents only ever run when you press for them.

The panel and the status bar follow the focused workspace and show its GitHub repository: the pull
request of that workspace, the whole merge queue, your other pull requests and what was merged last,
with the flaky and broken tests in a tab of their own. Pull requests that are tested together stand
under a heading that says what their batch is doing, with the groups it is split into while Mergify
looks for the one that failed. Below it stand the queues of other
repositories that have something in them. With no repository in focus, the panel shows the queue and your
pull requests of every repository with one. The other repositories are watched and notified of too. When a pull
request of one of them leaves the queue, the status bar names the repository, such as
`web#409 left the queue`, until you focus one of its workspaces with the panel open.

## Requirements

- Orca `>=1.4.274`, the desktop app.
- The [GitHub CLI](https://cli.github.com) (`gh`), logged in.
- A personal Mergify token, or the `mergify` CLI logged in.
- Local workspaces only: workspaces on SSH or paired hosts are not covered.

## Connecting

The Mergify panel offers two ways:

- **Connect with Mergify CLI** takes the token from `mergify auth login`.
- **Paste a token** takes a personal token, which starts with `mut_`.

The panel shows each step as it is reached and, if one fails, why and what to do about it.

The token is kept in Orca's encrypted plugin secrets and is sent only to `api.mergify.com`. To remove
it, press **Disconnect** in the panel's settings or run the `Mergify: Disconnect` command.

## Settings

Press **Settings** in the panel to choose where pull requests open, whose are shown, which agent fixes
tests, whether its pull requests open as drafts, and how often the queue is checked. Orca's own Settings,
under Plugins, has the same ones. Opening a pane in Orca needs the `orca` command line tool.

With **Show pull requests from** set to everyone, the panel also lists what others have open in the
repository on show, up to the newest 100. You are not notified of those, unless you queue one: from then
on it is followed as your own.

## Layout

```
orca-plugin.json    manifest
src/domain          queue, test health and fix dispatch rules
src/application     use cases, written against ports
src/adapters        the Mergify API and the local CLIs
src/adapters/orca   the Orca host
src/presentation    presenter, and the panel's page in panel/
src/vendor          copies of released packages: idiomorph 0.9.0 (0BSD), the Geist font 1.10.0
                    (OFL) and the licence of Lucide 1.97.0 (ISC), whose icons are in panel/icons.ts
src/worker.ts       composition root
```

Dependencies point inwards: `domain` imports nothing outside itself, and `application` imports only
`domain`. Orca transpiles the sources when it loads them, so there is no build step.

## Develop

Needs [Bun](https://bun.com), the `orca` command line tool and [pre-commit](https://pre-commit.com)
(`brew install pre-commit`).

```sh
bun install --frozen-lockfile    # also writes Orca's typings to .orca/types/ and installs the git hooks
pre-commit run --all-files       # every check a commit runs, the next three among them
bun check
bun lint
bun test
orca plugin test .        # the same tests as Orca itself runs them; once before a pull request
orca plugin validate .
orca plugin dev watch .    # loads this folder into Orca and prints its logs and reloads; Ctrl-C unloads it
```

## Trademark

The icon is the letter from Mergify's own, without its disc, used to show what the plugin works with. The plugin is not made or endorsed by
Mergify.
