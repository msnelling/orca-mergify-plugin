# Releases: design

## Intent

Users get a new version of the plugin at a moment the maintainer chooses, by one deliberate act, and the
version, the changelog and the tag cannot disagree.

Orca's plugin directory lists the newest `vX.Y.Z` tag of the repository, pinned to its commit and the
hash of its files. That makes a tag the point of no return:

- A listed version is permanent. A moved tag never replaces it, so a bad release is fixed only by a
  higher version.
- Users with automatic updates, Orca's default, get a release 12 hours after it is listed, unasked.
- A release that adds a capability, command, panel or event subscription waits as "Update needs review"
  until the user approves it.
- A release that raises `engines.orca` leaves users of older Orca on the last version they could run.

## Goals

- Merging one pull request is the release. Nothing else has to be remembered.
- The version is worked out from the Conventional Commits merged since the last release.
- `orca-plugin.json` stays the one place the version is stated.
- A changelog a user can read, in the repository and on the GitHub release.
- Every commit that reaches `main` is a Conventional Commit, checked before it is merged, as the version
  and the changelog are read from those commits.

## Non-goals

- Releasing on every merge to `main`.
- Pre-release or beta versions, and release branches for older versions.
- Running the plugin's lint, type-check and tests on GitHub: they need the Orca app.

## Anti-goals

- A tag whose commit states a different version in its manifest.
- A tag that is moved or deleted after it is pushed.

## Constraints

- `main` is protected: changes arrive by pull request, squash-merged.
- Commit types are enforced by commitlint, in the commit hook only. The commit that lands on `main` is
  written by GitHub when it squashes: its subject is the pull request's title when the pull request has
  more than one commit, and nothing checks a title. A title that is no Conventional Commit would merge,
  and release-please would leave the change out of the version and the changelog without a word.
- Nothing on GitHub runs lint, type-check or tests. Renovate's pull requests are checked out and checked
  by hand for the same reason.
- GitHub Actions are pinned to a commit digest, which Renovate keeps current.

## Approaches

1. **A standing release pull request, kept by release-please. Chosen.** A workflow keeps one pull request
   open that bumps the manifest's version and writes the changelog. Merging it tags the release. It is
   the standard tool for Conventional Commits with squash merges, it works through a protected `main`,
   and it makes the tag from the same commit that states the version. The cost is a third-party action,
   and a release pull request that nothing on GitHub checks.
2. **A release command run locally.** It could run Orca's checks before tagging, but it is home-grown,
   which the project's principles argue against, and it is two steps to remember.
3. **A written checklist.** Nothing to maintain, but the version, the changelog and the tag would each
   depend on being done right by hand.

## Design

### What is added

- `.github/workflows/release-please.yml`: runs `googleapis/release-please-action`, pinned to a digest,
  on every push to `main`, with `contents`, `pull-requests` and `issues` write permission and the
  built-in `GITHUB_TOKEN`.
- `release-please-config.json`: one package at the root.
  - `release-type: simple`, as no package manager owns the version. It writes `CHANGELOG.md`; it updates
    a `version.txt` only if one exists, and none will.
  - `extra-files`: `orca-plugin.json`, type `json`, jsonpath `$.version`.
  - `include-component-in-tag: false`, so that tags read `v0.2.0`, the form Orca's directory looks for.
  - `bump-minor-pre-major: true`, so that a breaking change before 1.0.0 gives 0.x+1.0, not 1.0.0. Going
    to 1.0.0 stays a decision, made with a `Release-As:` footer.
- `.release-please-manifest.json`: `{ ".": "0.1.0" }`.
- `orca-plugin.json` rewritten once as `JSON.stringify` writes it with two spaces, with no value changed.
  release-please parses the file and writes it back whole in that form, so the first release would
  otherwise turn its 58 lines into 162. A test holds the file to it, and another holds the two statements
  of the version, here and in `.release-please-manifest.json`, to each other.
- `.github/workflows/commitlint.yml`: on a pull request being opened, pushed to, reopened or having its
  title edited, runs commitlint on the title and on each of its commits, with the configuration in
  `package.json` that the commit hook uses, so that there is one set of rules. It installs with
  `bun install --frozen-lockfile --ignore-scripts`, as the `prepare` script needs Orca; it has read
  permission only; and the title reaches the command through an environment variable, never through the
  script's text.
- A repository setting: the subject of a squash merge is always the pull request's title, not "the
  commit's or the title". What was checked is then what lands.
- A **Releases** part in `CLAUDE.md`, under Workflow, and corrections to its lines that say that Claude's
  review is the only workflow and that nothing on GitHub repeats the commit hook.

### How a release happens

1. Pull requests merge into `main` as now. After each, the workflow opens or updates the release pull
   request, `chore(main): release X.Y.Z`: `fix` raises the patch, `feat` the minor.
2. When the maintainer wants to release, they check the release branch out and run
   `pre-commit run --all-files` and `orca plugin test .`, as for a Renovate pull request, and read the
   changelog. They note whether the release asks users for anything: a new capability, command, panel or
   event, or a higher `engines.orca`.
3. They merge it. The workflow tags the merge commit `vX.Y.Z` and publishes a GitHub release with the
   same notes.
4. They check the listing at `https://orca.dev/plugins/msnelling/orca-mergify-plugin`, where the
   directory shows what its own validation made of the release.

### Rules that go with it

- Only `feat`, `fix`, `perf` and `revert` commits, and a breaking change of any type, open a release. A
  change of another kind that users should get, such as a new cover, rides with the next release or carries
  a `Release-As:` footer.
- A pull request's title is marked breaking (`!`) when a user must act to keep what they had: a setting
  or command removed or renamed, or `engines.orca` raised.
- The commit lint is advisory, not a required check. A required check would never report on the release
  pull request, which starts no workflows, and so would block every release.
- A bad release is fixed forwards, by a new version. A tag is never moved or deleted.

### Order of work

1. Pull request 12 merges; its commit is tagged `v0.1.0` by hand and the repository gets the
   `orca-plugin` topic. That is the first listing.
2. This design lands as its own pull request, from a branch off `main`. With the manifest at 0.1.0 and
   the tag in place, release-please counts from there.
3. "Allow GitHub Actions to create and approve pull requests" is turned on in the repository's
   settings, or the workflow cannot open the release pull request. The squash subject is set to the pull
   request's title at the same time.

### Known limits

- A pull request opened with `GITHUB_TOKEN` starts no workflows, so neither Claude's review nor the commit
  lint runs on the release pull request. It changes only the version line and the changelog, and
  release-please writes its title.
- The directory validates a release against the latest Orca. A release that calls a host method that
  Orca has not shipped is held there until it does.

## Left to the builder

- The digests to pin the actions to, and the exact wording of the `CLAUDE.md` part.
- How a `Release-As:` footer survives the squash: GitHub builds the body from the commits' messages,
  so it may have to be written into the merge message by hand.
- How to confirm the setup before the first real release: the release pull request that appears after
  the next `feat` or `fix` merges is the test.
