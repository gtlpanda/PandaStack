# PandaStack

[![test](https://github.com/gtlpanda/PandaStack/actions/workflows/test.yml/badge.svg)](https://github.com/gtlpanda/PandaStack/actions/workflows/test.yml)

> **TL;DR** Hand Claude Code a task, or a whole app idea, and get back a change
> that is planned, built tests-first, reviewed, bug-hunted, QA'd, and released
> on your approval. Graphs of agents do the work; code, not prompts, decides
> what runs next, and every step is gated on real test results, never on an
> agent's word.
>
> ```
> /blueprint <idea>   read the doc or idea → one up-front interview → binding decisions → gated design → gated backlog → your one approval
> /build-app          the approved backlog, unattended: one /dev per slice → final QA → /bughunt --fix → one PR
> autobuild run       a feature list with frozen tests → Claude or Codex sessions → full gates → shared bughunt ledger
> /dev <task>         plan it (you approve) → build it tests-first → prove every acceptance criterion → QA
> /loop               keep a branch green: check → fix → review → QA, until it passes or needs you
> /release-pr [PR#]   docs into the PR → you approve the exact commit → merge once → verify the deploy
> /bughunt [PR#]      impact map → specialist hunters → blind skeptic + referee → a failing test per bug, run in a sandbox → (--fix) a proven, independently verified repair on its own branch
> ```
>
> Install: `git clone https://github.com/gtlpanda/PandaStack.git && cd PandaStack && ./install.sh`


## Engineering roadmap

See [ROADMAP.md](ROADMAP.md) for the phased coordination, evaluation, and reliability
roadmap. Each phase will be built and validated using PandaStack autobuild, with
frozen acceptance tests, a branch bug hunt, and a recorded dogfood demonstration.
Implementation has not started.

## Central agent settings

Edit `agent-config.json` in this checkout, then run:

```sh
node scripts/configure-agents.mjs sync
node scripts/configure-agents.mjs check
```

`maxConcurrentSubagents` defaults to **8** for both providers. Claude has separate
`claude.orchestrator`, `claude.advisor`, and `claude.subagents` objects, each with
`model` and `effort`. Defaults are Opus/high, Fable/high, and Sonnet/high.
`claude.agentOverrides` keeps checker, runner, and release-checker on Haiku; remove
an override to make that agent use the worker default. Effort accepts `low`,
`medium`, `high`, `xhigh`, or `max`; the selected model must support the value.

Sync updates Claude settings, graph agent frontmatter, workflow nodes, and phase
labels together. Tools and permissions stay unchanged. Workflow scripts cannot
read configuration files at runtime, so their pins are generated; `validate.sh`
rejects drift. The standalone `kit/agents` catalog keeps its own definitions.

Autobuild and `/build-app` read the central defaults when started. Existing
`autobuild.json` model overrides still win; `maxConcurrentSubagents` can also be
overridden there. `subagentModelForce` now defaults to `false`, preserving the
advisor and checker pins; an existing explicit `true` still forces one model.
Codex native hunts use the configured worker pool and Codex models/effort, separate
from the generated Claude workflow pins.

`codex.endpoints` is optional. It names other Responses API endpoints, such as a
local Ollama server, each with a `baseUrl` and its own Codex roles. A graph-host
run chooses one with `codexEndpoint`, and a resumed run cannot switch it. The other
entry points follow in G5.2b and G5.2c; endpoints that need a key arrive with G5.3
(`spec/contracts/g5-codex-endpoints.md`).

For interactive sessions launched with the central settings explicitly applied:

```sh
node /path/to/PandaStack/scripts/configure-agents.mjs claude
node /path/to/PandaStack/scripts/configure-agents.mjs codex
```

The Claude launcher syncs the definitions and injects native settings. Install the
PandaStack agents/workflows with `./install.sh` first. Existing installations that
symlink settings see synced changes; the installer preserves existing values in a
user-owned settings file, so use the launcher to apply the central settings over
those values. Explicit trailing CLI options can override launcher defaults.
The Codex launcher passes the concurrency setting without changing your personal
Codex config. Plain `codex` and already-running desktop chats keep their own config.

Concurrency is per session/pool, not a machine-wide or lifetime quota. Claude uses
`CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` and
`CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS` (verified in installed CLI 2.1.321);
workflow-local pools, such as security-audit's `--max-parallel`, may be lower.
Codex uses [`agents.max_concurrent_threads_per_session`](https://learn.chatgpt.com/docs/config-file/config-reference),
which counts spawned threads and excludes the primary thread. Older CLI releases
may not support these controls; this does not change host-imposed limits.

## What drives it

- **Code routes, agents are leaves.** Each graph is a workflow script that
  reads every agent's structured output and decides the next step. Agents never
  call each other, so a stuck loop, a skipped check, or a hallucinated "done"
  cannot steer the run.
- **Gates on evidence.** A step passes on the verify script's own last line, a
  passing assertion at `file:line`, or a CI result for the exact commit. An
  agent saying it passed counts for nothing.
- **The right model for each job.** An Opus orchestrator owns state, commits,
  and your approvals; a Fable advisor is called only at decision points
  (confirm a finding, gate a plan, unstick a loop, diagnose a failed deploy);
  Sonnet and Haiku subagents do the focused work. Every node defaults to high effort.
- **Review before merge, with an optional draft-first path.** Full mode requires
  a finished `/bughunt` before opening a PR. Opt-in PR-first mode allows a draft
  PR after focused commit checks; full regressions and broad review remain
  pending in the PR. The merge hook still requires a passing hunt and refuses
  pushes straight to the default branch. Required CI runs the full configured
  gate on this repo's PRs and `main`.
- **You stay in charge of the irreversible.** You approve every plan and every
  merge (for one exact commit); a rollback is only ever recommended, with evidence.

| Family | Graph | Run it with | What it does | Status |
|--------|-------|-------------|--------------|--------|
| build | [`graphs/blueprint/`](graphs/blueprint/README.md) | `/blueprint <idea>` | extractor (brief from doc, repo, request) → questioner (ranked interview, preflight, assumptions) → you answer once → architect designs, slicer cuts the backlog, advisor gates each → your one approval commits both on `integration/<app>`; research not built yet | interview, design, and backlog live-run |
| build | [`graphs/dev/`](graphs/dev/README.md) | `/dev <task>` | planner → advisor plan gate → you approve → scouts → implementer per component, tests first → acceptance auditor → the QA graph | live-tested |
| build | [`graphs/qa/`](graphs/qa/README.md) | `/loop` | checker → fixer → reviewer → qa-auditor, with the advisor confirming blocking findings before any fix | live-tested |
| build | [`graphs/release/`](graphs/release/README.md) | `/release-pr [PR#]` | scribe (docs in the PR) → readiness on the exact head → merger, once → deploy-watcher, evidence for the merge commit | routing tested with mocked agents; run live once on a real PR (reported by the owner) |
| build | [`graphs/hunt/`](graphs/hunt/README.md) | `/bughunt [PR# \| branch \| a..b]` | intake (exact commits, hunks, routing signals, a worktree at the head) → impact-mapper → one hunter per lens the change calls for (logic, contract, concurrency, security, errors, regression), in parallel → findings merged under stable ids in code → a blind skeptic per finding, the advisor refereeing the contested ones → a reproducer's failing test, run by `evidence.mjs` at the head and the merge-base in a sandbox, then re-run by the session → (`--propose`, `--fix`) a root-cause repair per reproduced bug in an isolated worktree, proven by the reproduction (passes with it, fails without it) and the suite, and in fix mode reviewed by an independent verifier with adversarial tests → a report with a computed disposition | live-run on a 10-case benchmark: 6 of 6 planted bugs found and reproduced, 0 false positives on bug-free changes, $9.64 for discovery |
| build | [`graphs/build/`](graphs/build/README.md) | `/build-app` | the driver, detached: one fresh headless `/dev --slice` session per backlog slice, its own checks (commit prefix, clean tree, frozen tests, its own verify), fast-forward onto `integration/<app>`, usage-limit waits, the backlog brakes; then one QA pass over the whole branch, the push, and one PR for you | live-run once end to end: a 7-slice CLI in 1 h 40 min (retro 24) |
| build | [`graphs/autobuild/`](graphs/autobuild/README.md) | `autobuild run [--backend codex]` (`/autobuild` sets a project up) | one fresh session per feature from `features.json`, independent gates, usage-limit pauses; full mode runs periodic/final reviews, opt-in PR-first mode defers broad checks to the PR; Claude uses guard/Stop hooks; Codex uses host-owned passing flags/commits; full mode finishes with the shared hunt graph and PR ledger; PR-first reports pending review | Both covered by provider integration tests, including reproduced fixes and unchanged PR gate acceptance; live results recorded separately |
| security | [`graphs/security-audit/`](graphs/security-audit/README.md) | `/security-audit --full` (explicit request only) | [Cloudflare's security-audit skill](https://github.com/cloudflare/security-audit-skill), vendored at a pinned commit and run by read-only agents (`Read, Grep, Glob`) over a read-only snapshot of `HEAD`, one stage per Workflow run with code between stages: four researchers and a synthesizer build a coverage ledger → hunting waves, a coverage critic after each, a minter for the gaps → one fresh verifier per candidate, then per record → `findings.json` gated by both upstream validators → `REPORT.md`, `NEEDS-VALIDATION.md` and `FINDINGS-DETAIL.md` written by code, never by a model; `task` and `export-remediation` give `/dev` the text for one finding. Source only: no target code runs, so nothing is `confirmed` and a report with none is not a clean bill of health | offline end to end in `scripts/test.sh`; two live audits of a small fixture through headless `claude -p` (28 and 30 agents, $2.93 and $3.05, about 9.5 minutes each; retro 42); the sandbox and the `quick` and `deep` profiles are later changes |
| marketing | [`graphs/seo/`](graphs/seo/README.md) | `seo-check.mjs check <dir> --site <url>` | so far only the check: a built site's title, description, canonical, Open Graph, and JSON-LD tags, duplicates across pages, the sitemaps (which decide the strict pages), and robots.txt, `SEO-CHECK: PASS\|FAIL`; the audit graph not built yet | check tested offline |

## Autobuild with Codex

Use your saved Codex CLI login to resume an existing autobuild project:

```bash
codex login status
cd /path/to/project
autobuild run --backend codex
```

For a new project, use `autobuild init --backend codex`. Existing configuration
and completed features are preserved. Codex models come from the `codex` block of
`agent-config.json` (shipped: Opus/Fable → `gpt-6-astra`, Sonnet → `gpt-6.1-sol`,
Haiku → `gpt-6-luna`).
Override the main model with `--model`; Claude remains the default backend.

Codex runs with the workspace-write sandbox. The host independently checks the
selected gate phase and commits passing work. Full mode runs the full gate;
PR-first mode runs focused acceptance and configured commit checks. Claude tool hooks and dollar/turn caps do
not transfer; Codex uses session timeouts and iteration limits. In full mode, its final hunt uses the shared graph
and writes the same validated PR-review ledger; the host executes evidence and
repair checks.
See the [Codex setup and backend differences](graphs/autobuild/tool/README.md#codex-backend)
for model overrides, skill installation, limits and frozen-file checks.

## Ship a draft PR before broad review

PandaStack supports opt-in **PR-first delivery** for Claude and Codex autobuild.
It keeps current-feature acceptance, frozen-input checks and Git-control checks
before commits. Configure fast secret/lint checks in `commitGate`; full
regressions, periodic/final review and the final hunt wait until the PR stage.
PandaStack's own `autobuild.json` currently enables this mode.

```bash
autobuild run --backend codex --delivery-mode pr-first
autobuild status
# In PR CI, run the original complete gate:
autobuild check --phase full
```

Set `"deliveryMode": "pr-first"` in the project's `autobuild.json` to also enable
explicit draft PR creation through the review hook. A command-line override
selects the loop mode only. Autobuild itself commits and reports `ready_for_pr`;
it does not push or open a PR. The build-app driver can open a draft and report
`awaiting_review`, or avoid pushing with `--no-pr`.

These statuses mean **review is pending**, not that the branch is merge-ready.
Full mode remains the default for other projects. Provider refusals are terminal;
changing delivery mode does not clear a refusal or retry blocked work.
See the [PR-first setup and recovery guide](docs/pr-first-delivery.md) for config,
CI, status meanings, rollback and current limitations.

## The build-app loop

The graphs above are the parts of one loop that builds an app or a feature end
to end. You describe the idea and answer one interview. You approve the design
and the backlog once, then leave. The work comes back as one PR to approve.

```
/blueprint  interview → design → backlog of /dev-sized slices          ← you approve the design + backlog
/build-app  per slice: /dev on integration/<app> → /verify → fast-forward
            done → one harness-repair over the branch → /bughunt --fix over the branch
                 → one PR, with what the hunt found and fixed → /release-pr   ← you approve the merge
/loop       a PR whose head changed → /bughunt (discover) → report
```

- A slice that gets stuck is marked blocked, and the other slices keep
  building. Two escalations on one slice re-plan it, and your decisions stay
  fixed; two more after the re-plan mark it stuck. A design call or a missing environment variable name sends you one
  ping.
- `docs/backlog.json` holds the plan, and only `/blueprint` writes it. Progress
  lives in a ledger inside `.git`, and each slice commit starts with `S<n>:`.
  A tested `backlog.mjs` ([core/skills/backlog](core/skills/backlog/SKILL.md))
  owns the format and the next-step rules.
- Three brakes stop the run and ping you:
  - a third re-plan of one app;
  - every remaining slice blocked;
  - three different slices escalating with none landing in between.
- Production deploys are never autonomous.

Built so far: `/blueprint` run 1 (interview), run 2a (design behind the
advisor gate), and run 3 (the backlog behind the same gate, and your one
approval), plus `/dev` (with a slice mode: one backlog slice, unattended, on
`integration/<app>`), `/loop`, `/release-pr`, and the backlog format and its
next-step rules (`backlog.mjs`), `/build-app` (the driver, the final QA pass, the bug hunt, the PR),
and `/bughunt` (discover, propose, fix: specialist hunters, a blind skeptic, a referee,
reproductions run in a sandbox, proven repairs; wired into `/build-app` and `/loop`).
The whole loop has run live once: a one-sentence request became a 7-slice CLI with 143
passing tests in 2 h 14 min and $57, with no human between the approval and the end
(retro 24). `/bughunt` has run live on a 10-case benchmark: all 6 planted bugs found and
reproduced, no false positives on the 4 bug-free changes, $9.64 for discovery (retro 29).
Next: research and spikes before the design, a look at the advisor's share of the cost (63% of
that build), and `/bughunt` on a real codebase's PRs, beyond the benchmark's tiny fixtures.

Families: **build** graphs change your code. **Marketing** graphs (SEO first) change what you
own, like your site and content, and their fixes ship as code PRs. **Sales** graphs (research,
scout, and sdr are planned) reach other people, so you approve every send. Marketing and sales
work from one brief per product, `docs/gtm.md` in that product's repo; the format is
[`core/skills/gtm-brief`](core/skills/gtm-brief/SKILL.md), and `gtm-brief.mjs check` checks a
brief's format.

It also carries the shared user-level config the graphs run on
(`settings.json`, `CLAUDE.md`, `loop.md`, the `verify` gate): one repo,
symlinked into `~/.claude/` on every machine.

## Layout

```
install.sh  settings.json  CLAUDE.md  loop.md   shared config, linked into ~/.claude/ (CLAUDE.md: the global rules, at most 200 lines)
core/skills/                                    skills more than one graph uses (verify, harness-review, knowledge-map, default-stack, gtm-brief, backlog, findings, bug-lenses, papercut)
core/agents/                                    agents more than one graph uses (advisor, checker)
core/bin/                                       statusline.sh (model, effort, directory, branch, worktree, context used)
kit/skills/  kit/agents/  kit/commands/         standalone tools that belong to no graph (see Kit below)
graphs/<graph>/agents/                          that graph's agents
graphs/<graph>/workflows/                       that graph's workflow script
graphs/<graph>/tests/                           that graph's routing tests (*.test.mjs)
graphs/<graph>/README.md                        roles, models, routing
scripts/                                        repo checks (test.sh, validate, install/secret/workflow tests)
```

Every agent, skill, workflow, command, and bin script lands in one flat
`~/.claude/<dir>/`, so each name must be unique across `core/`, `kit/`, and all
graphs. `validate.sh` and `install.sh` both refuse duplicates.

**Standalone.** PandaStack needs nothing else installed, and it never removes
or edits what other tools install. `scripts/check-refs.mjs` (run by
`validate.sh`) fails when a file names a skill, agent, workflow, or command
this repo does not ship and Claude Code does not build in, so a tool that works
only next to another toolkit cannot slip in. CI runs every check on a fresh
machine with nothing else installed.

**Skill lint.** `scripts/lint-skills.mjs` checks every `SKILL.md` the catalog
(`spec/offering-capabilities.json`) ships; vendored trees are not linted. Each
rule is pass or fail:

| Rule | Passes when |
|---|---|
| `FRONTMATTER` | `---` frontmatter has `name` and `description`, every line is `key: value`, and `name` is the directory name |
| `DESCRIPTION` | the description is at most 1024 characters and says when to use the skill ("Use when ...", "when the user says ...") |
| `BODY_LENGTH` | the body is at most 500 lines |
| `NUMBERED_STEPS` | the procedure has steps numbered 1 and 2 (list items or headings) |
| `STEP_COMMAND` | there is a concrete command: a shell code block or an inline `command` |
| `ERROR_RECOVERY` | a heading such as "Error recovery" or "Troubleshooting" opens a table or `failure -> fix` list, and no fix is only "try again", "retry" or "rerun" |

The last three are procedure rules; reference contracts (catalog kind
`shared-reference-contract`) are exempt. `scripts/skill-lint-baseline.json`
lists the violations accepted when the linter arrived. It is a ratchet: a
violation it does not list fails the run (`NEW`), and so does a listed one that
was fixed (`STALE`), until `node scripts/lint-skills.mjs --update-baseline`
removes it. That flag only removes entries; accepting a new violation is a hand
edit to the file, made in review. `tests/lint-skills.test.mjs` runs it in CI.

## What's installed and where

One repo, one install. Each piece, where it lives, and the state it keeps:

| Piece | In this repo | On your machine | State it keeps |
|---|---|---|---|
| The graphs (blueprint, dev, qa, release, hunt, build, seo, security-audit) | `graphs/<graph>/` | one link per skill, agent, and workflow in `~/.claude/` | in each target repo's git dir, never committed: `bughunt/<key>/` (the hunt ledger), `harness-build/<app>/`, `harness-dev/`, `security-audit/run-<N>/` (an audit run) |
| autobuild | `graphs/autobuild/tool/` (its own history kept) | `~/.local/bin/autobuild`, plus the `/autobuild` skill | in each project: `autobuild.json`, `features.json`, `PROGRESS.md`, `.harness/`, `logs/`; the hunt's control files in the project's git dir |
| The kit | `kit/` | one link per skill, agent, and command in `~/.claude/` | none |
| The review gate | `graphs/hunt/skills/bughunt/gate.mjs` | a `PreToolUse` hook in `~/.claude/settings.json`, active in every repo | reads the hunt ledger; `PANDASTACK_REVIEW_GATE=0` at launch turns it off, for a person, never for Claude |
| The rules | `CLAUDE.md` | `~/.claude/CLAUDE.md` (one link) | at most 200 lines; `validate.sh` pins its rails |
| Papercuts | `core/skills/papercut/` | the `papercut` skill, for Claude and Codex; `CLAUDE.md` tells agents to use it unprompted | `${PANDASTACK_PAPERCUT_DIR:-${XDG_STATE_HOME:-~/.local/state}/pandastack}/papercuts.jsonl` (0600): agents' structured friction reports, secrets redacted, never sent anywhere; `papercut.mjs summary` groups them by tool |
| Settings | `settings.json` | merged into your own `~/.claude/settings.json` | your values win; `permissions` untouched |
| Status line | `core/bin/statusline.sh` | `~/.claude/bin/statusline.sh` | none |
| CI and branch protection | `.github/workflows/test.yml` | GitHub | The full gate (`scripts/test.sh`'s suites as separate steps, plus the acceptance steps) on every PR and push to `main`, as three parallel `autobuild check --phase full --shard i/3` jobs; `main` requires the `test` check, which passes only when all three shards pass, admins included |

How a change reaches `main`:
1. Build and run the selected commit checks. In full mode, finish `/bughunt`
   before opening a PR; a docs-only change needs no hunt.
2. With repository PR-first opt-in, use `gh pr create --draft` to open the PR
   while broad review is pending. No review evidence is fabricated.
3. Full CI and review run against the exact PR head. Resolve failures before merge.
4. The automated merge hook still requires a hunt disposition of `pass`.
   Any exceptional release requires the owner's explicit decision with the
   remaining evidence limitations disclosed; PR-first is not a merge waiver.

## Kit

`kit/` holds standalone tools that belong to no graph: project setup
(`init-agents`, `init-ci`, `init-claude`, `init-env`, `init-monorepo`,
`init-tasks`, `init-tests`, `scaffold-app`, `dockerize`), audits (`security`,
the quick review of one change or one question, whose explicit-request
counterpart for a whole repository is the [`security-audit`](graphs/security-audit/README.md)
graph; `error-audit`, `dry`, `logging`, `seo`), investigation (`deep`, `deep-fix`),
git (`commit`, `clean-gone`, `release`), writing (`copywriting`,
`frontend-design`), Render (`render`, read-only), and project-specific ones
(`build-scraper`, `fix-scraper`, `build-bot-integration`, `vendor-lens`), plus
10 agents (design, UX, QA, wiring, Terraform, CloudFront, ads, ICP) and 2
commands (`aws-arch-review`, `founding-sales`). Kit agents pin a model but not
an effort or a tool list, so they keep every tool.

These replace the separate `claude-config` repo. Four of its tools were retired
because a graph does the job:

| Retired | Use instead |
|---|---|
| build | `/dev <task>`: planned, built tests-first, each acceptance criterion proven, QA'd |
| deep-qa | the QA graph, through `/loop` |
| regression-check | `/verify` |
| commit-push-pr | `/bughunt`, then `gh pr create`; PR-first opt-in permits an earlier draft |

## Install

```bash
git clone https://github.com/gtlpanda/PandaStack.git
cd PandaStack
./install.sh --dry-run   # see what would change
./install.sh             # link it
```

A plain `./install.sh` serves both apps. It links the Claude targets as above and,
when `codex` is on PATH or `~/.agents` exists, also the Codex entry skills (the same
as `--codex` below; if that Codex step fails it only warns and the Claude install
stands). Pick one app with `./install.sh --claude` (never touches `~/.agents`) or
`./install.sh --codex` (never touches `~/.claude`); the two flags are alternatives.
Which provider PandaStack uses follows the app you are in, without a flag, where it starts a provider
itself: `autobuild run` and `autobuild init`, `/build-app`'s driver and `pandastack doctor` (precedence:
`--backend`, `AUTOBUILD_BACKEND`, an `autobuild.json` `"backend"` pin, then the app you are in, then Claude).
`PANDASTACK_PROVIDER=claude|codex` overrides the detection (see
`core/skills/native-runtime/host-provider.mjs`). Not host-wired: the Codex-only runners (`bughunt`'s
`native-cli.mjs`, the blueprint, dev and release CLIs, the QA loop), which the skills' `## Codex runner`
sections route to. From inside Codex, a project that sets a USD budget (`limits.totalBudgetUsd`) fails to load
for a bare `autobuild run`, because Codex reports no dollar cost: pass `--backend claude` or pin the backend.

For Codex alone, install just the supported entry skills:

```bash
./install.sh --codex --dry-run
./install.sh --codex
./install.sh --codex --uninstall  # remove these links and restore conflicts
```

This links into `~/.agents/skills` only the entry skills the offering catalog
(`spec/offering-capabilities.json`) marks Codex install-eligible (every offering
whose codex row is not `unavailable`). It reads the catalog through
`core/skills/native-runtime/install-plan.mjs`, so `--codex` needs `node` on PATH;
if a planned skill's declared dependency is missing from the checkout, it exits 2
and changes nothing. It does not copy Claude settings, hooks, credentials, agent
definitions or workflows, change git hooks, or install a PATH command. The linked
skills use this checkout's native runners. Set `PANDASTACK_CODEX_SKILLS_DIR` to an
absolute directory for another skill location (for example `$HOME/.codex/skills`).
Conflicting entries are backed up beside that directory under
`.pandastack-codex-backups-<directory-name>/`; foreign skills and replacements made
after installation are preserved, and `--uninstall` restores only skills still in
the plan. `--skip` accepts `skills` or any planned skill (today `skills/autobuild`
or `skills/bughunt`) in this mode.

`--codex` never links, backs up or unlinks anything through a symlinked
destination or ancestor. The common `~/.agents/skills -> ~/.claude/skills`
arrangement (one skills directory for both) is the one symlinked layout it
accepts: there the Claude install's links are the Codex entries, so `--codex`
only registers and trusts the review gate (below), and `--uninstall --codex`
only removes it. It counts as shared when the Codex skills directory resolves to
the real Claude skills directory and that directory's `bughunt` links to this
checkout (to uninstall: when the gate is registered). Any other symlinked
layout is refused; choose a real dedicated skills directory.
No account installation is needed to run the repository's CLI directly.

If `~/.claude/settings.json` is already a file of your own, it is **merged,
not replaced**:
- Our hooks (the review gate) are added after yours.
- Keys you lack are filled in, and every key you have keeps your value.
- `permissions` is never touched.
- The status line (`core/bin/statusline.sh`, needs `jq` and `git`) is filled in
  only if you have no `statusLine` of your own.
- The dry run lists each addition.
- The file from before the merge is kept in the backup dir, and `--uninstall`
  puts it back byte for byte while the file is still what the merge wrote. If
  you edited it since, uninstall removes only our hooks.

To keep a file out entirely:

```bash
./install.sh --skip=settings.json,CLAUDE.md
```

`--skip` takes any target from the table below, or a whole directory
(`--skip=agents`). An unknown name is an error, not a silent install.

`install.sh` backs up anything already in the way to
`~/.claude/backups/<timestamp>/` with a manifest, then links. It is safe to
re-run: already-correct links are skipped and no new backup is made.

What gets linked (never the whole `~/.claude/`; it holds credentials, sessions,
history, and project state):

| Repo path                                    | Target                          | How                          |
|----------------------------------------------|---------------------------------|------------------------------|
| `settings.json`                              | `~/.claude/settings.json`       | one symlink, or merged into your own file |
| `CLAUDE.md`                                  | `~/.claude/CLAUDE.md`           | one symlink                  |
| `loop.md`                                    | `~/.claude/loop.md`             | one symlink                  |
| `{core,kit,graphs/*}/skills/<name>/`        | `~/.claude/skills/<name>`       | one symlink **per skill**    |
| `{core,kit,graphs/*}/agents/<name>.md`      | `~/.claude/agents/<name>.md`    | one symlink **per agent**    |
| `{core,kit,graphs/*}/workflows/<name>.js`   | `~/.claude/workflows/<name>.js` | one symlink **per workflow** |
| `{core,kit,graphs/*}/commands/<name>.md`    | `~/.claude/commands/<name>.md`  | one symlink **per command**  |
| `{core,kit,graphs/*}/bin/<name>`            | `~/.claude/bin/<name>`          | one symlink **per script**   |
| `graphs/autobuild/tool/bin/autobuild`        | `~/.local/bin/autobuild` (`PANDASTACK_BIN_DIR`) | one symlink; `--skip=local-bin/autobuild` |

`--skip` uses the target name (`--skip=agents/fixer.md`), not the repo path.

Every entry is linked on its own, not as a whole directory, so entries
installed by other tools (plugins, gstack, your own one-offs) keep working
alongside these. The review skill is named `harness-review` so it does
not collide with gstack's `review`.

## Update

```bash
cd PandaStack && git pull && ./install.sh
```

Links point at the checkout, so most edits take effect on the next session
without re-running install. Re-run after adding or removing a skill or agent;
it links new entries and prunes dangling links to removed ones.

## Uninstall

```bash
./install.sh --uninstall
```

Removes only symlinks that point into this repo, then restores the most recent
backup (the files that were in the way at install time) and deletes the
emptied backup dir.

## Machine-specific settings

Claude Code reads exactly these settings files, in increasing precedence:
`~/.claude/settings.json` (user), `.claude/settings.json` (project),
`.claude/settings.local.json` (project, gitignored). **There is no user-level
`settings.local.json`.** So:

- Anything portable goes in this repo's `settings.json`.
- Anything machine-specific (hook commands with absolute paths, local plugins)
  goes in the project's `.claude/settings.local.json`, or
  in your shell environment. `settings.local.json` is gitignored here and the
  pre-commit hook refuses to commit it.
- Claude Code itself writes to `~/.claude/settings.json` (for example `/config`
  changes and plugin toggles). Untested on this setup: whether those writes go
  through the symlink (repo file changes, link survives) or replace the link
  with a regular file. Check after your first `/config` change with
  `[ -L ~/.claude/settings.json ] && echo link || echo file`. If it is a file,
  diff it against the repo. Re-running `install.sh` merges into a regular file
  and never replaces it.

## Agent teams

`settings.json` ships with `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS` set to `"0"`
(present, off). To enable, set it to `"1"` in `settings.json` (portable) or
export it in your shell (one machine). Agent teams run each teammate as its own
Claude instance and cost roughly 7x the tokens of a normal session.

## Using /goal and /loop

**`/goal`** sets a completion condition that a small model checks after every
turn, reading the conversation. It runs no commands itself, so phrase the
condition as something Claude's own output shows:

```
/goal scripts/validate.sh exits 0 and the last line of /verify output is VERIFY: PASS, or stop after 15 turns
```

Requirements: the workspace is trusted (accept the dialog once) and hooks are
not disabled (`disableAllHooks` must not be `true`). Both are satisfied by
this repo's settings.

**`/verify`** is this repo's skill. A personal skill named `verify` replaces the
built-in `/verify`, and Claude Code also runs a skill of that name before each
commit it makes (documented in the skills reference). In a repo with no
detectable stack it prints `VERIFY: FAIL`, which is the intended answer: add a
`scripts/test.sh` or a test script so there is something to run.

It detects the stack (npm/pnpm/yarn/bun, pytest, go, terraform),
runs lint + typecheck + tests, and prints a block ending in `VERIFY: PASS` or
`VERIFY: FAIL` with every command and exit code. That block is the evidence a
`/goal` condition reads. It never passes when nothing ran, and fails when only
lint or formatting ran and no test-class step did.

**`/loop`** with no prompt follows `loop.md`: finish unfinished work, tend the
current branch's PR (review comments, red CI, merge conflicts), run the repair
graph, then small cleanup. `/loop 10m` repeats on an interval; bare `/loop`
self-paces.

## Graphs

Each graph documents its own roles, models, and routing in its README. The QA
graph is [graphs/qa/README.md](graphs/qa/README.md).

To add a graph: create `graphs/<name>/` with `agents/`, `workflows/`, `tests/`,
and a `README.md`, give every agent and workflow a name no other graph uses,
run `scripts/test.sh`, then `./install.sh`.

## Repo checks

```bash
scripts/test.sh           # runs all five below; ends with TEST: PASS|FAIL
scripts/validate.sh       # JSON valid, frontmatter complete, CLAUDE.md under 200 lines, every named tool ships here (check-refs.mjs), no secrets, no machine paths
scripts/test-install.sh   # install / re-install / uninstall against a temp HOME
scripts/test-secrets.sh   # proves the scanner and pre-commit hook block real key formats
scripts/test-workflow.sh  # runs every graphs/*/tests/*.test.mjs against scripted agents; checks every workflow parses
scripts/test-autobuild.sh # autobuild's suite against fake Claude/Codex CLIs, including gates, reviews and shared hunts
scripts/check-secrets.sh  # the scanner itself (prints "check-secrets: clean" or lists hits); also the pre-commit hook
node scripts/lint-skills.mjs  # SKILL.md rules against scripts/skill-lint-baseline.json (run in CI by tests/lint-skills.test.mjs)
```

The test scripts end with an explicit `PASS`/`FAIL` line.

`scripts/test-workflow.sh` runs its test files side by side, one child process per file, as
many at once as `PANDASTACK_TEST_JOBS` (default: the machine's available parallelism). Each
child gets its own `AUTOBUILD_STATE_HOME`; output is printed per file in sorted order, and
counts are taken when each child exits. A file still running after
`PANDASTACK_TEST_FILE_TIMEOUT_MS` (default 10 minutes) is killed and fails. A few files with
sub-second wall-clock budgets run first, alone. `PANDASTACK_TEST_JOBS=1` keeps the original serial run in one process, for
bisecting an interaction between files.

### Managed configuration doctor

Run `node scripts/pandastack.mjs doctor --repo "/absolute/project path" --backend codex --json`
(or `--backend claude`; omit `--json` for human output). `--model MODEL` applies the
same main-model override as managed autobuild launches. Doctor reads central and
project configuration, checks generated agent files without updating them, and
reports effective settings with their sources. It does not inspect credentials or
make model calls. Exit codes are 0 for ready, 2 for degraded/blocked, and 1 for
invalid invocation or unexpected failure.

Default inspection checks executable availability using the managed binary and
PATH selection without executing provider code, including `--version`. It reports
runtime version as null and model, effort, and concurrency controls as unknown,
with explicit evidence that execution was not performed. Missing executables remain
blocked; otherwise valid configuration is degraded until a trusted capability probe
supplies evidence. Earlier live version outputs describe prior behavior; current
default inspection deliberately leaves version unknown. The library's injected probe
is a trusted integration/testing boundary, not evidence read from project files;
for bare executable names it supplies discovery evidence as well. Explicit binary
paths are checked locally even with injection. These reports describe managed
launch configuration, not interactive sessions or account-level model access.
For the Codex backend, an informational `codex-cli` check names the Codex the launch
will use and any other `codex` on PATH, with versions read from npm `package.json`
files (not by running them). It always passes, so readiness does not depend on what
else is installed; `autobuild` preflight is what refuses an older Codex shadowing a
newer one.

### Local run lifecycle records

Autobuild roots and managed Claude/Codex builder/review sessions, plus build-app
roots and managed Claude sessions, write immutable metadata through
`core/skills/run-records/tracking.mjs`. Session parent IDs use async-scoped context;
each invocation gets a fresh ID. Availability probes and native hunt graph leaves
are not captured. Existing runner logs and ledgers remain authoritative.

The default store is Git's per-worktree `pandastack-runs` path. Set
`PANDASTACK_RUNS_DIR` to an absolute directory for a shared local store; library
callers can override it with `storeDir`. Use `createRunStore(directory).listRuns()`
and `readEvents(id)` from `core/skills/run-records/store.mjs` to inspect records.
Managed tracking rejects stores inside either the project or runner working tree,
including ignored directories, before creating any paths. The exact Git metadata
`pandastack-runs` namespace and its descendants remain supported, including linked
worktrees. For non-Git directories, the supplied canonical directories are protected.
Choose an external shared store; rejected placement emits the usual tracking warning
and executes work unrecorded. The direct `createRunStore` API has no placement restriction.
Store operations require Linux/WSL with `/proc/self/fd` directory anchors and fail
closed when those anchors are unavailable. Writes synchronize directory parents
and the publication directory; immutable replay retries the publication sync.
Only allowlisted settings are stored, never prompts, commands, output or credentials.
Effective merged adapter settings use runtime provenance where original provenance
is unavailable. Build-app records its selected model, including `HARNESS_BUILD_MODEL`.

Storage failures emit a bounded warning and preserve execution outcomes. Exceptions
are rethrown unchanged; interruption or a crash can leave a started record without
a terminal event. A conflicting supplied run ID does not modify the earlier run.
Focused tests under `tests/run-tracking.test.mjs` are discovered by normal workflow
CI. Fake-provider coverage does not establish native provider support or live
readiness; supervisor-run acceptance and live dogfood evidence remain required.

### Opt-in managed decision waiting

Autobuild can wait for explicitly assigned ordinary questions immediately before
one named feature's builder. Configure `decisions` as described in the
[autobuild decision gate guide](graphs/autobuild/tool/README.md#managed-decision-gate).
It waits without a model process, acknowledges the matching queue receipt before
launch, and supplies only delimited untrusted question/selected-answer data.
Approval requests require manual handoff and never release this gate.

Use a private external Linux/WSL local directory for the shared SQLite queue.
`decisions.runId` is a stable logical retry group, separate from fresh Phase 1
invocation/session IDs. Version 2 `PANDASTACK_DECISION` lines correlate waiting,
received and failed waits without answer text or actor data. These observations
do not yet establish complete trace coverage or model consumption. Queue failures
stop the builder; observational failures preserve queue and work behavior.
Native active-session delivery is not supplied by this gate. Unsupported
interactive adapters, including Claude, require explicit manual handoff; terminal
session resume is a separate capability. There is no provider fallback.

The separate [Codex delivery adapter](core/skills/decisions/codex-delivery.mjs)
accepts a caller-owned connected app-server transport and exact thread/active-turn
IDs. It reserves an ordinary question's dispatch durably before `turn/steer`, sends
only delimited untrusted question/selected-answer data, and commits the validated
turn receipt with queue acknowledgment. Identical acknowledged delivery/target
replay sends nothing. It never discovers or attaches to arbitrary sessions.

An interrupted or uncertain dispatch, mismatched receipt, or changed target
requires `MANUAL_HANDOFF`; there is no automatic resend or reset API. Reconcile
against the owned session before choosing further work. Ordinary queue ack cannot
clear an inflight native reservation. This is not an exactly-once remote-effects
guarantee, model-consumption proof, or merge/publish/deploy permission. Claude
interactive delivery remains unsupported. Adapter tests use synthetic owned
transports; the supervisor owns the final ephemeral-session live smoke and full
gates. Native receipts are separate from managed-launch trace receipts.

Observation output failures preserve decision results. Failed closing emissions
return and replay an incomplete snapshot without emitting again. The default
stdout sink handles asynchronous write errors; an earlier returned snapshot does
not prove a later write succeeded. On ordinary completion the owning autobuild
CLI waits up to one second for pending observation writes, allowing temporary
backpressure to clear. Broken output or the deadline marks pending traces
incomplete and preserves the workflow exit code, without output replay. The
decision ack CLI retains the safe `MANUAL_HANDOFF` code for uncertain native
dispatch; it leaves acknowledgment unset.
