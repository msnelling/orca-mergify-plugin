# Mergify plugin for Orca

Work with [Mergify](https://mergify.com)'s merge queue without leaving Orca. The plugin adds a sidebar panel and
a status bar item that queue your pull requests, tell you when one merges or fails, and put an agent to
work on flaky tests.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/panel-dark.png">
  <img src="docs/images/panel-light.png" width="380" align="top" alt="The Mergify panel: a pull request that left the queue because a flaky test failed, with buttons to queue it again, fix the test with an agent or quarantine it. Below it are the merge queue, another pull request and what merged recently.">
</picture>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/tests-dark.png">
  <img src="docs/images/tests-light.png" width="380" align="top" alt="The panel's Tests tab: how many of the repository's tests are broken, flaky, quarantined, dormant and healthy, then the broken and flaky ones. One is open, showing how often it fails, since which pull request, where it runs, its history and its latest error.">
</picture>

## What it does

- **Queue:** add the focused workspace's pull request to the merge queue, or take it out.
- **Watch:** follow your pull requests, those you opened and those checked out in your workspaces, and be
  notified when one merges, leaves the queue unmerged or has its queue request cancelled.
- **Recover:** see why a pull request failed, then requeue it, quarantine a failing test or start an agent
  to fix it.
- **Tests:** see how many of a repository's tests are broken, flaky, quarantined, dormant and healthy, and what
  is known of each. Quarantine one, lift its quarantine or start an agent to fix it.
- **Fixes:** each test remembers the agent sent at it: when, which pull request it opened and whether the test
  has failed since that merged. Another agent is offered only once the fix was abandoned or did not hold.

Nothing is quarantined, no quarantine lifted and no agent started, until you press for it.

## Requirements

- Orca `>=1.4.274`, the desktop app.
- The [GitHub CLI](https://cli.github.com) (`gh`), logged in.
- A personal Mergify token, or the `mergify` CLI logged in.
- Local workspaces only: workspaces on SSH or paired hosts are not covered.

## Install

```sh
orca plugin install msnelling/orca-mergify-plugin
```

The plugin runs code, so Orca first lists the access it asks for and prints the command to run again with
`--approve`. Then open **Mergify** in the right sidebar and connect. `orca plugin update --all` brings in
later versions.

## Connecting

The Mergify panel offers two ways:

- **Connect with Mergify CLI** takes the token from `mergify auth login`.
- **Paste a token** takes a personal token, which starts with `mut_`.

The panel shows each step as it is reached and, if one fails, why and what to do about it.

The token is kept in Orca's encrypted plugin secrets and is sent only to `api.mergify.com`. To remove
it, press **Disconnect** in the panel's settings or run the `Mergify: Disconnect` command.

## The panel

The panel and the status bar follow the focused workspace and show its GitHub repository.

- **Your pull request** comes first, with whether it is ready for the queue. One that is not can be queued all
  the same, and joins once it meets the queue's conditions. If you push to it before then, Mergify cancels the
  request and you have to queue it again. Drafts cannot be queued.
- **The merge queue** is shown whole. Pull requests that are tested together stand under a heading that says
  what their batch is doing, with the groups it is split into while Mergify looks for the one that failed.
- **Your other pull requests** and what merged last come next. If you choose to show pull requests from
  everyone, those of others are listed too, up to the newest 50. You are not notified of these unless you queue
  one: from then on it is followed as your own.
- The **Tests** tab lists the broken and flaky ones, worst first. Press a figure above them to see only those, such
  as the quarantined ones. Open a test for how often it fails, since which pull request, where it runs, its
  history and its latest error.
- **Other repositories** with something in their queue are at the bottom.

Press a pull request's name to open it. With no repository in focus, the panel shows the queue and your pull
requests of every repository that has a queue.

You are notified about the other repositories too. When a pull request leaves the queue in one of them, the
status bar names it, such as `web#409 left the queue`, until you focus one of that repository's workspaces with the
panel open.

## Commands

| Command | What it does |
| --- | --- |
| `Mergify: Queue pull request` | Queues the focused workspace's pull request |
| `Mergify: Dequeue pull request` | Takes it out of the queue |
| `Mergify: Refresh` | Checks every repository now, as pressing the status bar item does |
| `Mergify: Disconnect` | Removes the stored token |

## Settings

Press **Settings** in the panel to choose where pull requests open, whose are shown, which agent fixes
tests, whether its pull requests open as drafts, and how often the queue is checked. Orca's own Settings,
under Plugins, has the same ones. Opening a pane in Orca needs the `orca` command line tool.

## Layout

```
orca-plugin.json    manifest
src/domain          queue, test health and fix dispatch rules
src/application     use cases, written against ports
src/adapters        the Mergify API and the local CLIs
src/adapters/orca   the Orca host
src/presentation    presenter, and the panel's page in panel/
src/vendor          copies of released packages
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

## Licence

[MIT](LICENSE), except for these, which keep their own licences:

- idiomorph 0.9.0 (0BSD), in `src/vendor/idiomorph`.
- The Geist font 1.10.0 (OFL), in `src/vendor/geist`.
- The Lucide icons 1.97.0 (ISC). Their shapes are in `src/presentation/panel/icons.ts` and their licence is in
  `src/vendor/lucide`.

The MIT licence does not cover the plugin's icon either. It is the letter from Mergify's own, without its disc,
used to show what the plugin works with. It is Mergify's trademark, and the plugin is not made or endorsed by
them.
