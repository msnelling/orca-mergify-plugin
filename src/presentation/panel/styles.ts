// Orca gives a panel's page its theme as `--orca-*` variables, and a `dark` or `light` class on <html>. The surface, the
// lines and the sizes are those of Orca's own pull request sidebar, so that the two look like one app.

/** Orca's interface font is not loaded in a panel's page, so its first choice is served from here. */
const fontFace = (url: string) => `@font-face { font-family: 'Geist'; src: url('${url}') format('woff2'); font-weight: 100 900; }`

const RULES = `
:root {
  --surface: var(--orca-card);
  --line: var(--orca-border);
  --quiet: var(--orca-muted-foreground);
  --bad: var(--orca-destructive);
  /* The variables have no colours for these: they are the ones Orca itself uses. */
  --good: #15803d;
  --warn: #a16207;
  --merged: #8250df;
  --held: #0369a1;
  --merge: #1aa63e;
  color-scheme: light;
}
:root.dark { --good: #86efac; --warn: #facc15; --merged: #c084fc; --held: #7dd3fc; color-scheme: dark; }

*, *::before { box-sizing: border-box; }
html, body { height: 100%; margin: 0; }
body { background: var(--surface); color: var(--orca-card-foreground); font: 13px/1.45 'Geist', var(--orca-font-sans); font-variant-numeric: tabular-nums; -webkit-font-smoothing: antialiased; }
main { padding-bottom: 12px; }
main:focus { outline: none; }
h1, h2, p, ul { margin: 0; padding: 0; }
h1 { font-size: 13px; font-weight: 600; }
ul { list-style: none; }
i { color: var(--quiet); font-style: normal; font-weight: 400; }
strong { font-weight: 600; }
code { padding: 1px 5px; border-radius: 4px; background: var(--orca-muted); font: 12px var(--orca-font-mono); user-select: all; }
.quiet { color: var(--quiet); }
.fine { color: var(--quiet); font-size: 11px; }
.spoken { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }

.icon { flex: none; width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.icon.good { color: var(--good); }
.icon.bad { color: var(--bad); }
.icon.warn { color: var(--warn); }
.icon.merged { color: var(--merged); }
.icon.faint { color: var(--quiet); }
.icon.turning { animation: turn 1.2s linear infinite; }
@keyframes turn { to { transform: rotate(1turn); } }

button, input, select { font: inherit; color: inherit; }
button { cursor: pointer; border: 1px solid transparent; border-radius: 6px; padding: 3px 10px; background: none; white-space: nowrap; }
button.merge { background: var(--merge); color: #fff; font-weight: 500; }
button.merge:hover { background: color-mix(in srgb, var(--merge) 88%, #fff); }
button.primary { background: var(--orca-primary); color: var(--orca-primary-foreground); font-weight: 500; }
button.primary:hover { opacity: 0.9; }
button.secondary { border-color: var(--line); background: var(--orca-secondary); color: var(--orca-secondary-foreground); }
button.secondary:hover { background: var(--orca-accent); color: var(--orca-accent-foreground); }
button.quiet { padding-inline: 6px; }
button.quiet:hover { color: var(--orca-foreground); background: var(--orca-accent); }
button.tool { display: grid; place-items: center; width: 24px; height: 24px; padding: 0; color: var(--quiet); }
button.tool:hover { background: var(--orca-accent); color: var(--orca-accent-foreground); }
button.open { flex: 1 1 0; min-width: 0; overflow: hidden; padding: 0; border: 0; border-radius: 3px; text-align: left; text-overflow: ellipsis; }
button.open:hover { text-decoration: underline; text-underline-offset: 3px; }
button:disabled, button[aria-disabled='true'] { opacity: 0.55; cursor: default; }
:focus-visible { outline: 2px solid var(--orca-ring); outline-offset: 1px; }
.actions { display: flex; flex-wrap: wrap; gap: 6px; padding: 0 12px 10px 34px; }

/* Lines run from edge to edge; what is in them starts at 12px. */
.block { padding: 10px 12px; }
.toolbar { display: flex; align-items: center; gap: 8px; height: 36px; padding: 0 8px 0 12px; border-bottom: 1px solid var(--line); }
.toolbar h1 { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.aside { display: flex; align-items: center; gap: 2px; margin-left: auto; }
.title { display: flex; align-items: center; gap: 8px; }
.title button.open { flex: none; font-weight: 600; text-decoration: underline; text-decoration-color: var(--line); text-underline-offset: 3px; }
.row { display: flex; align-items: center; gap: 8px; min-height: 34px; padding: 4px 12px; }
li > .row:hover, summary.row:hover { background: color-mix(in srgb, var(--orca-accent) 45%, transparent); }
.grow { flex: 1 1 0; min-width: 0; }
.name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fact { flex: none; color: var(--quiet); font-size: 12px; }
.author { flex: 0 1 auto; min-width: 0; max-width: 35%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.time { min-width: 34px; text-align: right; }

/* As Orca's own switch between all, human and bot comments. */
.tabs { display: flex; gap: 2px; margin: 8px 12px; padding: 2px; border: 1px solid var(--line); border-radius: 8px; background: var(--orca-background); }
button.tab { flex: 1; padding: 3px 8px; color: var(--quiet); }
button.tab:hover { color: var(--orca-foreground); }
button.tab[aria-current] { background: var(--orca-accent); color: var(--orca-accent-foreground); }
.tabs + * { border-top: 1px solid var(--line); }

.badge { flex: none; padding: 1px 7px; border: 1px solid; border-radius: 5px; font-size: 10px; font-weight: 600; letter-spacing: 0.04em; line-height: 16px; text-transform: uppercase; }
.badge.good { --tone: var(--good); }
.badge.bad { --tone: var(--bad); }
.badge.warn { --tone: var(--warn); }
.badge.held { --tone: var(--held); }
.badge.plain { --tone: var(--quiet); }
.badge { color: var(--tone); border-color: color-mix(in srgb, var(--tone) 30%, transparent); background: color-mix(in srgb, var(--tone) 12%, transparent); }

section + section, .block + section, .toolbar + .note { border-top: 1px solid var(--line); }
.section { display: flex; align-items: center; gap: 7px; min-height: 38px; padding: 0 8px 0 12px; color: var(--quiet); }
.section h2 { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; font-weight: 600; letter-spacing: 0.05em; text-transform: uppercase; }
.section .aside { flex: none; }
.section .aside .badge + .fact { margin-left: 5px; }
.section .fact { padding-right: 4px; }
.count { min-width: 20px; padding: 0 6px; border: 1px solid var(--line); border-radius: 10px; background: var(--orca-muted); font-size: 11px; line-height: 17px; text-align: center; }

.card .headline { margin: 8px 0 3px; overflow-wrap: anywhere; }
.card .why { margin-top: 6px; color: var(--bad); overflow-wrap: anywhere; }
.card .block > button { width: 100%; margin-top: 10px; }
.card > ul { border-top: 1px solid var(--line); }
.tally { display: flex; flex-wrap: wrap; gap: 4px 14px; padding: 8px 12px; border-top: 1px solid var(--line); color: var(--quiet); font-size: 12px; }
.tally span { display: flex; align-items: center; gap: 5px; }

/* What is not in the queue stands apart from what is. */
ul:has(> .batch) + ul, ul:has(> .batch) + .row { border-top: 1px solid var(--line); }
.batch + .batch { border-top: 1px solid color-mix(in srgb, var(--line) 60%, transparent); }
/* Pull requests of one batch hang on one line. */
.mates > li + li > .row::before { content: ''; position: absolute; left: 18.5px; top: -10px; width: 1px; height: 20px; background: var(--line); }
.batch .row { position: relative; }
.stage { display: flex; gap: 8px; padding: 8px 12px 0; color: var(--quiet); font-size: 11px; font-weight: 500; }
.stage .fact { font-size: 11px; }
/* The parts of a split batch stand in from it, on a line of their own. */
.parts { margin: 4px 0 8px 18px; border-left: 1px solid var(--line); }
.own .open { font-weight: 550; }
.own .fact:not(.time) { color: var(--orca-foreground); }
.progress { display: flex; align-items: center; gap: 10px; padding: 0 12px 9px 34px; }
.bar { flex: 1; height: 3px; overflow: hidden; border-radius: 2px; background: var(--orca-muted); }
.fill { display: block; width: calc(100% * var(--share)); height: 100%; border-radius: 2px; background: var(--merge); transition: width 0.6s ease; }
.fill.bad { background: var(--bad); }

.verdict { padding: 0 12px 6px 34px; }
/* On a card it stands by itself; in the list of tests, among the details. */
details > .attempt { padding: 0 12px 8px 34px; font-size: 12px; }
summary { cursor: pointer; list-style: none; }
summary::-webkit-details-marker { display: none; }
.chevron { color: var(--quiet); transition: transform 0.15s; }
details[open] .chevron { transform: rotate(90deg); }
.figures { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 2px; padding: 8px; }
.figure { display: flex; flex-direction: column; align-items: flex-start; min-width: 0; padding: 4px 4px 5px; border: 1px solid transparent; border-radius: 6px; }
button.figure:hover, button.figure[aria-pressed='true'] { background: color-mix(in srgb, var(--orca-accent) 45%, transparent); }
button.figure[aria-pressed='true'] { border-color: var(--quiet); }
button.figure[aria-pressed='true'] .fine { color: inherit; }
.figure .number { font-size: 17px; font-weight: 600; line-height: 1.25; }
.figure .broken { color: var(--bad); }
.figure .flaky { color: var(--warn); }
.figure .quarantined { color: var(--held); }
.figure .healthy { color: var(--good); }
.figure .dormant, .figure .none { color: var(--quiet); }
.figures + * { border-top: 1px solid var(--line); }
.note + .figures { border-top: 1px solid var(--line); }

.row.test { min-height: 46px; padding-block: 6px; }
.row.test .name { display: block; }
details[open] > .row.test .name { white-space: normal; overflow-wrap: anywhere; }
.details { display: flex; flex-direction: column; gap: 10px; padding: 2px 12px 14px 34px; font-size: 12px; }
.details .row { min-height: 0; padding: 0; }
.choices { display: flex; flex-wrap: wrap; gap: 6px; font-size: 13px; }
dl { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 3px 12px; margin: 0; }
dt { color: var(--quiet); }
dd { display: flex; margin: 0; overflow-wrap: anywhere; }
dd button.open, .attempt button.open { white-space: nowrap; text-decoration: underline; text-decoration-color: var(--line); text-underline-offset: 3px; }
.history { display: flex; gap: 2px; height: 6px; }
.history span { flex: var(--share) 1 0; min-width: 6px; border-radius: 2px; background: var(--quiet); }
.history .healthy { background: var(--merge); }
.history .flaky { background: var(--warn); }
.history .broken { background: var(--bad); }
.ends { display: flex; justify-content: space-between; margin-top: 4px; }
.failure { overflow: hidden; border: 1px solid var(--line); border-radius: 6px; }
.failure p { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 5px 9px; overflow-wrap: anywhere; }
.failure pre { margin: 0; padding: 7px 9px; border-top: 1px solid var(--line); background: var(--orca-background); font: 11px/1.5 var(--orca-font-mono); white-space: pre-wrap; overflow-wrap: anywhere; }

.fresh { animation: fresh 2s ease-out; }
@keyframes fresh { from { background: color-mix(in srgb, var(--merged) 35%, transparent); } }

.note { display: flex; gap: 8px; padding: 8px 12px; color: var(--warn); }
.note .icon { margin-top: 3px; }
.refusal { padding: 4px 12px 10px; color: var(--bad); }
.block .refusal { padding: 8px 0 0; }

.intro { display: flex; flex-direction: column; gap: 10px; }
.intro > p:first-of-type { color: var(--quiet); }
.step { align-items: flex-start; padding-block: 8px; }
.step .icon { margin-top: 2px; }
.step.todo { color: var(--quiet); }
.step .actions { padding: 8px 0 2px; }
form label, .setting label { display: block; margin-bottom: 5px; }
.field { display: flex; gap: 6px; }
input, select { min-width: 0; padding: 4px 8px; border: 1px solid var(--orca-input); border-radius: 6px; background: var(--orca-background); }
input { flex: 1; }
input[aria-invalid='true'] { border-color: var(--bad); }
select { width: 100%; }
.hint { margin-top: 6px; color: var(--quiet); font-size: 12px; }
.hint.wrong { color: var(--bad); }
header.block { border-bottom: 1px solid var(--line); }
header.block h1 { flex: 1; }
.setting + .setting { margin-top: 14px; }
.setting .fine { margin-top: 5px; }
.account { display: flex; align-items: center; gap: 8px; border-top: 1px solid var(--line); }

@media (prefers-reduced-motion: reduce) {
  *, *::before { animation: none !important; transition: none !important; }
}
`

export const stylesWith = (fontUrl: string) => fontFace(fontUrl) + RULES
