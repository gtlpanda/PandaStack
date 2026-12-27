# Optional site QA preview

This graph is in development. No build, release, or verification workflow invokes it.
The standalone skill lives under optional/ so the default installer and native catalog stay
unchanged. To try it, explicitly reference [SKILL.md](optional/site-qa/SKILL.md) in a session.
For a clean checkout with Node 22+ and Playwright Chromium available, run from this directory

```sh
npm ci --prefix optional/site-qa --ignore-scripts
node --test integration/browser.test.mjs
```

If needed, install Chromium with `optional/site-qa/node_modules/.bin/playwright install chromium`.
The tests start a temporary loopback app. No live accounts or model calls are needed.

The live revision fixture requires Git 2.36 or newer for `git ls-tree --format`.
Use an absolute browser cache path, the default cache, or Playwright's package-local
store (`PLAYWRIGHT_BROWSERS_PATH=0`). The live fixture checks the resolved Chromium
executable and every directory from `/`. Each must belong to root or the runner,
with no symlinks or group or other write permissions. Even sticky shared parents fail.
The temporary directory follows the same ownership rule, but a shared one is allowed if its sticky bit is set.
Trust boundary is other Linux accounts on a normal local filesystem. This is not
binary provenance or protection against the same UID.

## Browser helper

Use only disposable local fixtures. Copy [example.json](optional/site-qa/example.json)
and adapt it to the target. Run `node optional/site-qa/run.mjs --disposable /path/to/plan.json`.
Each journey starts a fresh browser context at 1440×900 and 390×844. Backend state is shared.
The helper blocks cross-origin routed requests, service workers and WebSockets. This can affect
results. Redirects may leave the origin before detection. It provides no infrastructure isolation or protection from backend side effects.

For a first inventory use a plan like

```json
{"environment":"disposable","origin":"http://127.0.0.1:4000","mode":"inventory","journeys":[{"name":"Home","path":"/"}]}
```

Journey actions are click, fill, press, select and reload. Use unique light-DOM CSS selectors.
Supply a string value for fill, press, select, text and value. End with an explicit assertion
of visible, hidden (after visible), exact trimmed rendered text, or exact field value.
A failed step needs triage. Inspect the numbered JSON rows and failure screenshots in the
printed temporary directory. The 15-minute scheduling budget applies between journeys.

| Exit | Meaning |
| --- | --- |
| 0 | All planned checks passed with no observed omissions or signals |
| 1 | A journey step failed |
| 2 | Inventory only, no controls, blocked work, missed controls or review signals |
| 3 | Setup, plan or runner error |

The inventory samples the top-level visible DOM after navigation and each step.
Identity uses viewport width, pathname and ID or positional CSS path. Dynamic lists, reused
IDs across states, hash routes, shadow roots, frames and delayed rendering can distort counts.
An exercised control means an action completed. Only assertions provide outcome evidence.
Phone width uses desktop Chromium, without physical touch or device testing.

## Remaining engineering work

- Automate route and state discovery, stable identities, role fixtures and reset hooks.
- Add durable run history, resumption, evidence comparison and separate reviewer dispatch.
- Implement bounded repair orchestration with unchanged-plan and regression gates.
- Extend browser, accessibility, visual, performance and resilience coverage.
- Add dashboard, seeded evaluation suite and opt-in installer integration.
