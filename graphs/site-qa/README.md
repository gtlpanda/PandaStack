# Optional site QA preview

This graph is in development. The CI job exercises disposable fixtures only.
The standalone skill lives under optional/ so the default installer and native catalog stay
unchanged. To try it, explicitly reference [SKILL.md](optional/site-qa/SKILL.md) in a session.
For a clean checkout with Node 22+ and Playwright Chromium available, run from this directory

```sh
npm ci --prefix optional/site-qa --ignore-scripts
node --test integration/browser.test.mjs
```

If needed, install Chromium with `optional/site-qa/node_modules/.bin/playwright install chromium`.
The tests start a temporary loopback app. No live accounts or model calls are needed.

Use an absolute browser cache path, the default cache, or Playwright's package-local
store (`PLAYWRIGHT_BROWSERS_PATH=0`). The live fixture checks the resolved Chromium
executable and every directory from `/`. Each must belong to root or the runner,
with no symlinks or group or other write permissions. Even sticky shared parents fail.
The temporary directory follows the same ownership rule, but a shared one is allowed if its sticky bit is set.
Keep `TMPDIR` short. Chromium's socket path must fit in 107 bytes, and the live fixture stops if it does not.
Trust boundary is other Linux accounts on a normal local filesystem. This is not
binary provenance or protection against the same UID.

## Linux CI fixture

The `fixture` job in [test.yml](../../.github/workflows/test.yml) runs on every pull request
and push to main. It runs the live controls when `graphs/site-qa/**` or that workflow
changed. Otherwise it passes without them. If it cannot compare the commits, it fails.
The job is read-only and has a 20-minute limit. The required `test` check passes only
when this job and every gate shard passed, so a failed fixture blocks the merge.
Default tests check construction offline. Only the explicit live step starts Chromium.

To see the job and run it again:

```sh
gh pr checks <pr>
gh run list --workflow test.yml --commit <head sha>
gh run rerun <run id> --failed
```

To run the same controls from this directory, use a non-root Linux user, Node 24.24.0,
Git 2.36 or newer, iproute2, util-linux, coreutils and Chromium's system libraries. Native user, PID
and network namespaces with loopback must be available. Use a writable browser cache.

```sh
env -u SITE_QA_FIXTURE_LIVE node --test tests/fixture-live.test.mjs
npm ci --prefix optional/site-qa --ignore-scripts --no-audit --no-fund
node optional/site-qa/node_modules/playwright/cli.js install chromium
SITE_QA_FIXTURE_LIVE=1 node --unhandled-rejections=strict --test --test-reporter=tap tests/fixture-live.test.mjs
```

CI requires four named passes with Playwright 1.62.1 and sandboxed Chromium 151.
Healthy and regression cases compare two fixture revisions. The base setup failure
control checks that invalid evidence prevents publication. C0 records routing,
redirect and deadline observations. An unattempted prefetch is inconclusive.
The job logs the tested revision and observations. It validates capture hashes
before cleanup and uploads no artifacts. The skeptic is a deterministic mock.
These controls provide no live model evaluation or approval for a production site.

## Mac VM check

[lima-fixture.py](tools/lima-fixture.py) runs the same four controls inside the Lima guest, in the
container that `autobuild mac run --site-qa-browser` would create. The real supervisor builds the
arguments. The tool changes only the command after the image, uses a pod without a network, and
stops on any AI tool, login or key. It does not prove the launcher or a full autobuild run.

Run it by hand in the guest. It needs two clones at the reviewed commit, one for the tool and one
with the site QA packages installed, and a local image built once from this recipe:

```dockerfile
FROM localhost/autobuild-node24:1
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/browsers
RUN npx --yes playwright@1.62.1 install --with-deps chromium && chmod -R a+rX,go-w /opt/browsers
```

```sh
podman build --pull=never -t localhost/site-qa-browser:1 - < Containerfile
python3 -I -B graphs/site-qa/tools/lima-fixture.py --project <clone> --commit <full sha>
```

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
