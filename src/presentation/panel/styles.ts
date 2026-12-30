// Orca gives a panel's page its theme as `--orca-*` variables, and a `dark` or `light` class on <html>.
export const STYLES = `
:root {
  --lane: #8250df;
  --flaky: #8f5f00;
  --failed: var(--orca-destructive);
  --line: var(--orca-border);
  --quiet: var(--orca-muted-foreground);
  color-scheme: light;
}
:root.dark { --lane: #a371f7; --flaky: #d9a12b; color-scheme: dark; }

*, *::before { box-sizing: border-box; }
html, body { height: 100%; margin: 0; }
body {
  background: var(--orca-background);
  color: var(--orca-foreground);
  font: 13px/1.45 var(--orca-font-sans);
  font-variant-numeric: tabular-nums;
}
main { display: flex; flex-direction: column; min-height: 100%; max-width: 620px; padding: 14px 16px 10px; }
h1, h2, p, ul { margin: 0; padding: 0; }
ul { list-style: none; }
h1 { font-size: 16px; font-weight: 620; letter-spacing: -0.01em; overflow-wrap: anywhere; }
h2 { font-size: 13px; font-weight: 600; }
strong { font-weight: 600; }
code { padding: 1px 5px; border-radius: 4px; background: var(--orca-muted); font: 12px var(--orca-font-mono); user-select: all; }
.aside { color: var(--quiet); }
.spoken { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
main:focus { outline: none; }

button, input, select { font: inherit; border-radius: 6px; }
button { cursor: pointer; white-space: nowrap; border: 1px solid transparent; padding: 3px 10px; background: none; color: inherit; }
button.primary { background: var(--orca-primary); color: var(--orca-primary-foreground); font-weight: 550; }
button.primary:hover { opacity: 0.9; }
button.secondary { border-color: var(--line); }
button.secondary:hover { background: var(--orca-accent); color: var(--orca-accent-foreground); }
button.quiet { padding-inline: 0; color: var(--quiet); }
button.quiet:hover { color: var(--orca-foreground); text-decoration: underline; text-underline-offset: 3px; }
button:disabled, button[aria-disabled='true'] { opacity: 0.55; cursor: default; text-decoration: none; }
:focus-visible { outline: 2px solid var(--orca-ring); outline-offset: 2px; }
.actions { display: flex; flex-wrap: wrap; gap: 6px 12px; margin-top: 8px; }

header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; gap: 2px 12px; margin-bottom: 14px; }
header p { color: var(--quiet); }
footer { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-top: auto; padding-top: 16px; color: var(--quiet); font-size: 12px; }
footer p { min-width: 0; overflow-wrap: anywhere; }
.notes { margin-bottom: 14px; color: var(--flaky); }
.refusal { margin-top: 6px; color: var(--failed); }
main > .refusal { margin: 0 0 12px; }
.empty { max-width: 46ch; color: var(--quiet); }


.setting { margin-bottom: 16px; }
.setting label { display: block; margin-bottom: 5px; }
select { width: 100%; max-width: 320px; padding: 4px 6px; border: 1px solid var(--orca-input); background: var(--orca-background); color: inherit; }
.account { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; margin-top: 4px; padding-top: 14px; border-top: 1px solid var(--line); }

.intro { max-width: 36ch; margin: 6px 0 14px; }
.intro h1 { margin-bottom: 6px; font-size: 19px; line-height: 1.25; letter-spacing: -0.015em; text-wrap: balance; }
form { margin-top: 18px; }
.field { display: flex; gap: 6px; margin-top: 6px; }
input { flex: 1; min-width: 0; padding: 4px 9px; border: 1px solid var(--orca-input); background: transparent; color: inherit; }
input[aria-invalid='true'] { border-color: var(--failed); }
.hint { margin-top: 6px; color: var(--quiet); }
.hint.wrong { color: var(--failed); }

/* The lane: one gutter of 28px, one line, and the stops on it. */
.lane { padding-bottom: 2px; }
.lane > li { position: relative; padding: 0 0 18px 28px; }
.lane > li::before { content: ''; position: absolute; left: 7px; top: 10px; bottom: -10px; width: 3px; background: var(--line); }
.lane > li:last-child::before { display: none; }
.lane > li:last-child { padding-bottom: 4px; }
.dot { position: absolute; z-index: 1; left: 2px; top: 3px; width: 13px; height: 13px; border: 3px solid var(--line); border-radius: 50%; background: var(--orca-background); transition: border-color 0.3s, background-color 0.3s; }
.target .dot, .done .dot { border-color: var(--lane); background: var(--lane); }
.queued .dot { border-color: var(--lane); }
.lane > .target:has(+ .stretch) { padding-bottom: 0; }
.lane > .stretch { min-height: 60px; padding-top: 6px; color: var(--quiet); }
.stretch strong { color: var(--orca-foreground); }
.fill { position: absolute; left: 7px; bottom: -10px; width: 3px; height: calc((100% + 20px) * var(--share)); background: var(--lane); transition: height 0.6s ease; }
.lane > .others { color: var(--quiet); }
.others .dot { left: 5px; top: 6px; width: 7px; height: 7px; border: 0; background: var(--line); }
/* What is not in the queue hangs on by a dashed line. */
.lane > li:has(+ .ready)::before, .lane > li:has(+ .requested)::before { background: repeating-linear-gradient(var(--line) 0 4px, transparent 4px 8px); }
.busy .dot { border-color: var(--lane); border-top-color: var(--line); animation: turn 0.9s linear infinite; }
.requested .dot { border-color: var(--lane); border-top-color: var(--line); animation: turn 0.9s linear infinite; }
.failed > .dot { border-color: var(--failed); background: var(--failed); }
.todo { color: var(--quiet); }
.hit { animation: hit 0.8s ease-out; }
@keyframes turn { to { transform: rotate(1turn); } }
@keyframes hit { from { box-shadow: 0 0 0 0 var(--lane); } to { box-shadow: 0 0 0 14px transparent; } }

.pull-request { display: flex; justify-content: space-between; align-items: flex-start; gap: 4px 10px; }
.pull-request > div { min-width: 0; }
.name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 560; }
button.name { display: flex; align-items: center; gap: 5px; max-width: 100%; padding: 0; border: 0; line-height: inherit; }
button.name span { overflow: hidden; text-overflow: ellipsis; }
button.name:hover span { text-decoration: underline; text-underline-offset: 3px; }
button.name svg { flex: none; fill: none; stroke: var(--quiet); stroke-width: 1.25; }
button.name:hover svg { stroke: currentColor; }
.name i { margin-right: 3px; color: var(--quiet); font-style: normal; font-weight: 400; }

.departure { position: relative; margin-bottom: 16px; padding: 0 0 14px 28px; border-bottom: 1px solid var(--line); }
.departure > .dot { border-color: var(--failed); background: var(--failed); }
.why { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 4; color: var(--failed); overflow-wrap: anywhere; }
.failures { margin-top: 10px; }
.failure { padding: 10px 0; border-top: 1px solid var(--line); }
.departure .failure:last-child { border-bottom: 1px solid var(--line); margin-bottom: 12px; }
.flaky { color: var(--flaky); }
.broken { color: var(--failed); }

.tests { margin-top: 18px; padding-top: 8px; border-top: 1px solid var(--line); }
.heading { display: flex; justify-content: space-between; align-items: center; }

@media (prefers-reduced-motion: reduce) {
  *, *::before { animation: none !important; transition: none !important; }
}
`
