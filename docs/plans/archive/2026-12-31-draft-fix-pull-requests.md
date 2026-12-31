# Draft fix pull requests: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A setting decides whether fix agents open their pull requests as drafts or ready for review.

**Architecture:** The setting joins the existing ones in `src/application/settings.ts`, the manifest and the
panel. The worker turns it into `asDraft` for the fix dispatcher, which passes it to `composeBrief`. The
domain knows only `asDraft`, not the setting.

**Tech stack:** TypeScript, Bun, Orca's plugin platform. No new dependencies.

**Spec:** `docs/plans/2026-12-31-draft-fix-pull-requests-design.md`

## Global constraints

- Key `fixPullRequestsAs`; values `ready for review` (default) and `draft`, in that order.
- Panel label and manifest title: `Open fix pull requests as`; panel options `Ready for review` and `Draft`.
- Bun for everything, never npm, npx or Node. Never commit with `--no-verify`.
- No real token, person, email, repository name or home path in any file.

## Review focus

1. The setting is changed between two fixes: the second follows the new value (Task 2, step 1).
2. A failing check is fixed rather than a test: its brief states the choice too (Task 2, step 1).
3. A very long test name with many samples: the draft instruction survives the cut (Task 2, step 1).
4. The stored value is not one on offer: the default applies (Task 1, step 1).
5. Orca refuses the change: the message is beside this setting, not another (Task 1, step 1).

---

### Task 1: The setting

**Files:**
- Modify: `src/application/settings.ts`, `orca-plugin.json`, `src/presentation/panel/settings-view.ts`
- Test: `src/application/settings.test.ts`, `src/manifest.test.ts`, `src/presentation/panel/view.test.ts`

**Interfaces:**
- Produces: `FIX_PULL_REQUESTS = ['ready for review', 'draft'] as const` and
  `PluginSettings.fixPullRequestsAs: (typeof FIX_PULL_REQUESTS)[number]`, both in `settings.ts`.

- [ ] **Step 1: Write the failing tests**
  - `settings.test.ts`: `DEFAULT_SETTINGS` gains `fixPullRequestsAs: 'ready for review'`; the invalid input gains
    `fixPullRequestsAs: 'closed'` and still gives the defaults; `set` gains `fixPullRequestsAs: 'draft'`.
  - `manifest.test.ts`: after the `fixAgent` row, expect
    `['fixPullRequestsAs', 'string', DEFAULT_SETTINGS.fixPullRequestsAs, [...FIX_PULL_REQUESTS], undefined, undefined]`.
  - `view.test.ts`: the chosen options gain `['ready for review', 'Ready for review']` after `['claude', 'Claude']`, and
    the interval assertion's `slice(2)` becomes `slice(3)`. The `fixAgent` refusal test now expects
    `setting-fixPullRequestsAs` as the next label. Add:

```ts
test('a refused choice of how fixes open says so beside it', () => {
  const { markup } = settingsWith({ fixPullRequestsAs: 'draft' }, { refusal: { subject: 'setting fixPullRequestsAs', message: 'Orca did not answer.' } })
  assert.deepEqual(chosen(markup)[2], ['draft', 'Draft'])
  assert.match(markup, /name="fixPullRequestsAs"[\s\S]*role="alert">Orca did not answer\.<\/p><\/div>\s*<div class="setting"><label for="setting-activePollSeconds"/)
})
```

- [ ] **Step 2: Watch them fail.** `bun test src/application/settings.test.ts src/manifest.test.ts src/presentation/panel/view.test.ts`
  fails on the missing setting.
- [ ] **Step 3: Implement.** Read the value with `choice(stored.fixPullRequestsAs, FIX_PULL_REQUESTS)`. Add the
  manifest entry after `fixAgent`. In the panel, add a `setting(...)` after `fixAgent`, its labels in a
  `Record<PluginSettings['fixPullRequestsAs'], string>` like `AGENT_LABELS`.
- [ ] **Step 4: Watch them pass.** The same command passes, then `bun check`, `bun lint` and
  `orca plugin validate .`.
- [ ] **Step 5: Commit** as `feat: add a setting for how fix pull requests open`.

### Task 2: The brief follows the setting

**Files:**
- Modify: `src/domain/fix-dispatch.ts`, `src/application/dispatch-fix.ts`, `src/worker.ts`, `README.md`
- Test: `src/domain/fix-dispatch.test.ts`, `src/application/dispatch-fix.test.ts`, `src/worker.test.ts`

**Interfaces:**
- Consumes: `PluginSettings.fixPullRequestsAs` from Task 1.
- Produces: `BriefInput.asDraft: boolean` (required). In `createFixDispatcher`'s deps,
  `preferences: () => Promise<{ agent: string; asDraft: boolean }>` replaces `agent`.

- [ ] **Step 1: Write the failing tests**
  - `fix-dispatch.test.ts`: existing `composeBrief` calls gain `asDraft: false`, except the limit test, which takes
    `asDraft: true` and also asserts that the brief includes `open a draft pull request`. Add:

```ts
test('the brief says whether the pull request opens as a draft or ready for review, for a test and a check', () => {
  for (const target of [t, c]) {
    const brief = (asDraft: boolean) => composeBrief({ target, defaultBranch: 'main', asDraft, verdict: null, failures: [] })
    assert.ok(brief(true).includes('open a draft pull request when the fix is proven.'))
    assert.ok(brief(false).includes('open a pull request, ready for review, when the fix is proven.'))
    assert.ok(!brief(false).includes('draft'))
  }
})
```

  - `dispatch-fix.test.ts`: `make` takes `asDraft?: boolean` (default `false`) and passes
    `preferences: async () => ({ agent: 'claude', asDraft: over.asDraft ?? false })`. Add:

```ts
test('the agent is told to open a draft when that is preferred', async () => {
  const m = make({ asDraft: true })
  await m.fix.dispatch(testLogin, null)
  assert.ok(m.sent().brief.includes('open a draft pull request'))
})
```

  - `worker.test.ts`: add

```ts
test('each fix opens its pull request as the setting says when it is dispatched', async () => {
  const b = await boot({ storage: { tracking: stored409LeftWithFlakyLogin } })
  await b.settle()
  await b.worker.request('fix.dispatch', { kind: 'test', repository: 'acme/api', testName: 'test_login_timeout', testId: 't-1', projectId: 'p-api' })
  assert.deepEqual(await b.worker.request('settings.change', { key: 'fixPullRequestsAs', value: 'draft' }), { ok: true })
  await b.worker.request('fix.dispatch', { kind: 'check', pullRequest: 'acme/api#409', checkName: 'ci / test', projectId: null })
  const prompts = (b.host.callsOf('workspace.create') as { prompt: string }[]).map(({ prompt }) => prompt)
  assert.deepEqual(prompts.map((prompt) => prompt.includes('open a draft pull request')), [false, true])
  await b.worker.deactivate()
})
```

- [ ] **Step 2: Watch them fail.** `bun test src/domain src/application src/worker.test.ts` fails on the missing
  wording.
- [ ] **Step 3: Implement.** `rules` takes `asDraft` and words the instruction exactly as the tests do.
  `launchAt` reads `preferences()` once per dispatch and uses it for both the brief and the agent. The worker
  supplies it from one `settings.read()`, with `asDraft` being `fixPullRequestsAs === 'draft'`.
- [ ] **Step 4: Update the README.** Its Settings section begins: "Press **Settings** in the panel to choose where
  pull requests open, which agent fixes tests, whether its pull requests open as drafts, and how often the queue
  is checked."
- [ ] **Step 5: Watch everything pass.** `bun test`, `bun check`, `bun lint`, `orca plugin validate .` and
  `orca plugin test .`.
- [ ] **Step 6: Commit** as `feat: tell fix agents whether to open a draft pull request`.
