# PandaStack

[![test](https://github.com/gtlpanda/PandaStack/actions/workflows/test.yml/badge.svg)](https://github.com/gtlpanda/PandaStack/actions/workflows/test.yml)

PandaStack is an engineering harness for **Claude Code** and **Codex**. Give it a
task, or a whole app idea, and it returns a change that has been:
- planned;
- built tests-first;
- reviewed, QA'd and hunted for bugs;
- released, with production merges left to you.

**How the work is organised.** *Graphs* do the work. A graph is a program in which
code picks each next step; agents are leaves that do one bounded job and return
structured output.

**How work passes.**
- **Building and reviewing pass on evidence:** a test result, CI on the exact
  commit, or a failing test that reproduces a bug. An agent saying it passed
  counts for nothing.
- **Plans and designs pass on judgement:** the advisor agent's, and then yours.

```bash
git clone https://github.com/gtlpanda/PandaStack.git && cd PandaStack && ./install.sh
```

## What you run

| Graph | Command | What it does |
|---|---|---|
| [blueprint](graphs/blueprint/README.md) | `/blueprint <idea>` | **Plans an app or feature.** Reads your design doc or idea and the repo, then interviews you once, only on the decisions that are expensive to change later. It designs the app and cuts it into a backlog of slices that `/dev` can each build in one run. The advisor gates the design and the backlog, and your one approval commits both on `integration/<app>`. |
| [build](graphs/build/README.md) | `/build-app` | **Builds the approved backlog, unattended.** One fresh `/dev` session per slice, and a slice lands only after the driver's own checks. Then one QA pass over the whole branch and `/bughunt --fix`, then one PR for you. |
| [dev](graphs/dev/README.md) | `/dev <task>` | **Builds one task, then commits it.** It plans the task (the advisor approves the plan; `--review` makes it wait for yours), builds it tests-first, and proves each acceptance criterion with a passing test. Then it runs the QA graph. |
| [qa](graphs/qa/README.md) | `/loop` | **Keeps a branch green:** verify, fix, review, QA audit, until it passes or needs you. When the PR's head changes, it runs a fresh `/bughunt`. |
| [release](graphs/release/README.md) | `/release-pr [PR#]` | **Releases a PR.** Writes the docs into the PR and checks readiness on the exact head. It merges once, after you approve that commit or the repo's [merge policy](#how-it-decides) does, then looks for deploy evidence for the merge commit. |
| [hunt](graphs/hunt/README.md) | `/bughunt [PR# \| branch \| a..b]` | **Hunts a change for bugs.** Maps the change's impact, runs the specialist hunters it calls for, and has a blind skeptic challenge every finding, with the advisor refereeing. Each confirmed bug gets a reproduction test, run in a sandbox at the head and at the merge-base. Areas a hunter left unread get one follow-up step, and the report names whatever is still unread. `--fix` repairs reproduced bugs on their own branch, and an independent verifier checks each repair. |
| [autobuild](graphs/autobuild/README.md) | `autobuild run` | **Builds a feature list.** Takes a `features.json` whose acceptance tests are frozen and runs one fresh agent session per feature. A feature counts as done only when the gates pass. On Codex the host commits it; on Claude Code the session commits it, under a hook that reruns the gate. A final bug hunt closes the run (in PR-first mode, the hunt moves to the PR). `/autobuild` sets a project up. |
| [security-audit](graphs/security-audit/README.md) | `/security-audit --full` | **Audits a whole repository's source**, with [Cloudflare's security-audit method](https://github.com/cloudflare/security-audit-skill). Read-only agents work over a snapshot of `HEAD`, a fresh verifier checks every candidate, and code writes the reports. It runs only on an explicit request. |

The optional [site QA preview](graphs/site-qa/README.md) runs scripted Chromium
journeys against disposable local apps. Invoke it explicitly from its skill file.
It stays outside the default install and release gates.

**On each app.**
- **Claude Code:** these are skills, and `/loop` follows `loop.md`. `autobuild` is
  a command on your PATH.
- **Codex:** six skills have a "Codex runner" section that points the session at a
  native command-line runner, which runs the same graph with Codex behind each
  step. The six are `/blueprint`, `/build-app`, `/dev`, `/release-pr`, `/bughunt`
  and `/security-audit`, and the runners include `dev-native.mjs` and
  `native-cli.mjs`.
  - **autobuild:** runs with `autobuild run --backend codex`.
  - **`/loop`:** has no Codex entry point. On Codex, the QA graph runs through
    `graphs/qa/tool/qa-loop.mjs`, which `/build-app`'s driver uses for its final
    QA.
  - **Sandbox:** the workers that edit files run in Codex's sandbox by default. You
    can turn that off for your machine, and `/dev` then starts one
    [only with the review gate in place](graphs/dev/README.md#native-codex-sandbox).
- **Models:** the graphs' agents take each role's model from
  [`agent-config.json`](docs/configuration.md).

**On each system.** Every PandaStack pull request is checked on Linux and macOS.
- **Linux and WSL2:** the full set. A hunt's reproduction tests need a non-root user
  and Linux's process isolation.
- **macOS:** the graphs run and local run records are saved, but a hunt there cannot
  reproduce a bug with a test. The decision queue, and the security audit's journal and
  partial reports, still need Linux.

```
/blueprint   interview → design → backlog                 ← you approve the design and the backlog
/build-app   per slice: /dev on integration/<app> → checks → fast-forward
             → one QA pass → /bughunt --fix → one PR      ← you approve the merge (/release-pr)
autobuild    features.json + frozen tests → one session per feature → gates → final /bughunt
/loop        keeps a PR green; a new head gets a fresh /bughunt
```

**Where state lives.** Each of the graphs
(blueprint, dev, qa, release, hunt, build, seo, security-audit) keeps its run
state in each target repo's git directory, and it is never committed. Examples:
- `bughunt/<key>/` (the hunt ledger);
- `harness-build/<app>/`;
- `security-audit/run-<N>/` (an audit run).

autobuild keeps `autobuild.json`, `features.json` and `PROGRESS.md` in the
project. See [`docs/development.md`](docs/development.md#where-state-lives).

### Running builds in parallel

For concurrent builds, declare `services` in `autobuild.json` and give each
loop an independent clone. Rootless Podman gives each build private services,
so two databases can listen on the same loopback port.

| Platform | Check two clones before running | Monitor builds |
| --- | --- | --- |
| [Linux and WSL2](graphs/autobuild/tool/WSL.md) | `autobuild doctor --peer /path/to/second-clone` | `autobuild status --all` |
| [macOS with Lima](graphs/autobuild/tool/MAC.md) | `autobuild mac doctor first --peer second --backend codex` | `autobuild mac status --all` |

On macOS, follow the [setup and import guide](graphs/autobuild/tool/MAC.md)
before running `autobuild mac run first --backend codex`. The guest has its own
queue, credentials and Git history. Export committed work with
`autobuild mac export first ../first.bundle`. Ordinary host builds still use
`autobuild run` and a separate registry. Keep shared host resources to one loop.

## How it decides

- **Code routes, and agents are leaves.** Each graph reads every agent's
  structured output and picks the next step.
  - **The program:** on Claude Code, a graph is a Workflow script; on Codex,
    PandaStack's own runners drive it.
  - **No agent-to-agent calls:** graph agents never call each other, so a stuck
    loop, a skipped check or a made-up "done" cannot steer a run. A builder
    session may still use subagents of its own.
- **Gates read evidence.** A build or review step passes on:
  - the verify script's own last line;
  - a passing assertion at `file:line`;
  - a CI result for the exact commit;
  - a reproduction run at the head and at the merge-base.
- **Some gates are judgement, and they say so.** The advisor makes those calls.
  It is an agent with its own configured model, called only at decision points:
  - to gate plans, designs and backlogs;
  - to confirm blocking findings;
  - to referee contested bugs;
  - to diagnose a stuck loop.

  Its decisions are a model's call, not a test result.
- **No merge without a hunt.** A review-gate hook in both Claude Code and Codex
  checks an agent's git and PR commands:
  - **Opening a PR** (`gh pr create`) needs a finished `/bughunt` that covers the
    head, unless the change touches documentation only.
  - **Merging** (`gh pr merge`) needs that hunt to have passed, again unless the
    change is documentation only.
  - **Pushing** straight to the default branch is always refused.
  - **The off switch** (`PANDASTACK_REVIEW_GATE=0`, set at launch) is for a
    person.
  - **PR-first projects:** a project can opt in to
    [PR-first delivery](docs/pr-first-delivery.md), which lets a draft PR open
    before the broad checks and the hunt. Its merge still needs a passing hunt.
- **A declined step is a gap, never a pass.** A provider's safety filter sometimes
  declines a hunt step. The report names it and the other steps still count. Another
  provider can cover a declined hunter with `/bughunt --fill`, or you can assign that
  kind of hunting to it up front
  ([`bughuntLensProviders`](graphs/hunt/README.md)).
- **You keep the irreversible steps.**
  - You approve the design and the backlog.
  - `/release-pr` asks you before it merges, and merges only that exact commit. It
    skips the question only when the repo's merge policy passes: the PR goes into a
    branch that is not production, its required checks are green, its hunt passed, it
    touches no guarded files, and every code commit traces to a plan you approved. The default branch counts as production unless
    `.pandastack/merge-policy.json` says otherwise, and `"autoMerge": false` there
    turns this off.
  - Production deploys are never autonomous, and a rollback is only ever
    recommended.
- **Models are fixed before a run starts.** They come from config and never
  switch partway through. A failure stops and reports; PandaStack never moves the
  work to another provider by itself.

## What has run for real

**On Claude Code:**
- **The whole loop, once** (retro 24). A one-sentence request went through
  `/blueprint` and `/build-app` to a 7-slice reading-list CLI with 143 passing
  tests: 2 h 14 min and $57.
  - **No person involved:** an agent stood in for the person, answering the
    interview and giving the approval.
  - **No PR:** the scratch repo had no GitHub remote, so no PR was opened.
  - **No hunt:** `/bughunt` did not exist yet.
  - **Cost:** the advisor was 63% of the build's model spend.
- **`/bughunt` on a 10-case benchmark** (retro 29). It found and reproduced all 6
  planted bugs and raised no false positives on the 4 bug-free changes. Discovery
  cost $9.64.
- **`/security-audit`:** two live audits of a small fixture (retro 42), about $3
  and 9.5 minutes each.
- **PandaStack builds itself.** autobuild built, among others:
  - the Codex-parity features;
  - the security-audit profiles;
  - the harness fixes (retro 43, 74, 93).

  No agent merges a code PR here without a passing bug hunt.

**On Codex** (Codex CLI 0.167, 2026-11-22 and 23). Each run used throwaway
repositories, with the operator driving the runners:
- `/dev` and `/bughunt`;
- `/release-pr`, all five steps, on a throwaway GitHub repository;
- `autobuild`;
- the QA loop, on a real failing test;
- `/blueprint`, twice;
- `/build-app`, twice, without opening a PR. The second run built a 7-slice
  backlog, and the driver's checks then braked it: the final QA had edited a
  frozen test. That bug is now fixed.
- `/security-audit`, four bounded runs on three models. Every run reported the
  planted command injection as a lead.

Records are in [`docs/evidence/`](docs/evidence/).

**What that doesn't show.**
- **Reliability:** a run or two is a sample, not a reliability figure.
- **Untested on Codex:** long runs, usage-limit waits and resume, and the PR-first
  and decision-gate paths.
- **Unaided runners:** no Codex session has followed a runner section on its own.
- **Certification:** the offering catalog (`spec/offering-capabilities.json`)
  certifies nothing for live use.

## Not built yet

- **Other model providers** (G5). Open-weight models and OpenRouter, reached
  through Codex's `model_providers`.
  - **Done:** named endpoints exist for direct graph-host runs, and for `/dev`
    and `/blueprint` on Codex (`--endpoint`), and for the step of a Codex hunt that
    writes tests (`--reproduce-on`).
  - **Still to come:**
    - the `/release-pr` and QA-loop wrappers;
    - autobuild, `/build-app`, the hunt's other steps and security-audit;
    - endpoints that need a key;
    - a first run with a real model behind an endpoint.
- **Evals** (G1). What runs today is offline only: versioned trial records, paired
  quality-first comparisons and repeated suites with a CLI
  ([`docs/evals/`](docs/evals/README.md)), over 5 synthetic cases and 1 replayed
  real bug. There is no live adapter yet.
- **Roadmap Phases 3–8** ([`ROADMAP.md`](ROADMAP.md)):
  - telemetry and real-task evaluations;
  - global scheduling;
  - a chief-of-staff interface;
  - research and spikes before a design;
  - isolated security validation;
  - production readiness.

  Phases 1 and 2 are done: run records with a configuration doctor, and a shared
  decision queue ([`docs/managed-runs.md`](docs/managed-runs.md)).
- **Browser checks in the normal flow.** The building blocks exist (the site QA
  preview, a journey contract, a record of what a browser check saw, and slow-save
  measurement), but no graph uses them yet.
- **Running the code it audits.** `/security-audit` is source-only: no target code
  runs, so no finding is ever `confirmed`, and a report with none is not a clean
  bill of health.
- **Marketing.** Only a few small pieces exist:
  - the SEO check (`seo-check.mjs`);
  - the product-brief format (`gtm-brief`);
  - the kit's `copywriting` and `seo` skills.

  PandaStack stays an engineering harness; marketing work belongs in separate
  harnesses built from its core.

Ranked gaps and their status: [`docs/roadmap/harness-gap-analysis.md`](docs/roadmap/harness-gap-analysis.md).
Practice grades and the parity backlog: [`docs/roadmap/practice-parity.md`](docs/roadmap/practice-parity.md).

## Install

```bash
git clone https://github.com/gtlpanda/PandaStack.git
cd PandaStack
./install.sh --dry-run   # see what would change
./install.sh             # link it
```

**What it links.**
- **Into `~/.claude/`:** each skill, agent, workflow and command, one by one.
- **Into `~/.agents/skills`:** when Codex is present, the entry skills.
- **Both apps:** the review-gate hook.

**Your files.**
- **Your settings:** your own `~/.claude/settings.json` is merged, not replaced.
- **Anything in the way:** it is backed up first.

**Other commands.**
- **One app only:** `./install.sh --claude` or `./install.sh --codex`.
- **Update:** `git pull && ./install.sh`.
- **Uninstall:** `./install.sh --uninstall` removes only its own links and puts
  back what was there.

Details: [`docs/install.md`](docs/install.md).

**Models.** Set each role's model in `agent-config.json`, then run
`node scripts/configure-agents.mjs sync`:

| Role | Claude Code | Codex |
|---|---|---|
| Orchestrator | Opus | `gpt-6.2-sol` |
| Advisor | Fable | `gpt-6.3-astra` |
| Subagents | Opus | `gpt-6.2-sol` |
| Checker, runner and release-checker | Haiku | `gpt-6-luna` |

**When the orchestrator setting applies.** It applies when PandaStack starts the
session itself: autobuild, `/build-app`, the hunt, or the Claude launcher. A
session you start yourself keeps its app's own model; only its graph's agents use
this table.

**Concurrency.** Up to 16 subagents run at once in one session. Details:
[`docs/configuration.md`](docs/configuration.md).

## Also in the box

- **The kit.** 27 skills, 10 agents and 2 commands that belong to no graph:
  - **project setup:** `init-*`, `scaffold-app`, `dockerize`;
  - **before you start:** `in-your-own-words`, which repeats your task back for you to confirm;
  - **audits:** `security`, `error-audit`, `dry`, `logging`, `seo`;
  - **investigation:** `deep`, `deep-fix`;
  - **git:** `commit`, `clean-gone`, `release`;
  - **writing:** `copywriting`, `frontend-design`;
  - **Render:** `render`, read-only;
  - **project-specific:** a few, such as `build-scraper` and `vendor-lens`.

  They replace the old `claude-config` repository. Its `build`, `deep-qa`,
  `regression-check` and `commit-push-pr` were retired in favour of `/dev`,
  `/loop`, `/verify` and `/bughunt`.
- **Shared configuration**, linked into `~/.claude/`:
  - `settings.json`;
  - `CLAUDE.md`, the global rules, kept to 200 lines;
  - `loop.md`, which `/loop` follows;
  - a status line.
- **The `pandastack` command**, run from your checkout as
  `node scripts/pandastack.mjs <command>`:
  - `doctor`: checks a project's setup before a run;
  - `gc`: shows the disk space finished hunts still use, and frees it with `--apply`
    ([guide](docs/self-clean.md));
  - `provider-report`: counts the hunt steps each provider completed or declined;
  - `agent start --prepare`: prepares a Codex worker in its own clone and prints the
    command that starts it;
  - `decision` and `approve`: answer a queued question, or approve a plan.
- **Shared skills:**
  - `/verify`: runs the project's tests, lint and typecheck, and ends with
    `VERIFY: PASS` or `VERIFY: FAIL`;
  - `/seo-check`: checks a built site's HTML for missing or broken SEO tags;
  - `papercut`: agents file their own friction reports, kept on your machine.

## Documentation

| Read | For |
|---|---|
| [`docs/install.md`](docs/install.md) | install options, the Codex install, what gets linked, update, uninstall |
| [`docs/configuration.md`](docs/configuration.md) | models, concurrency, Codex endpoints, `/goal`, `/verify`, `/loop` |
| [`docs/pr-first-delivery.md`](docs/pr-first-delivery.md) | opening a draft PR before broad review |
| [`docs/managed-runs.md`](docs/managed-runs.md) | the configuration doctor, run records, decision waiting |
| [`docs/self-clean.md`](docs/self-clean.md) | finding and removing what finished hunts leave on disk |
| [`docs/development.md`](docs/development.md) | layout, where state lives, repo checks, CI, how a change reaches `main` |
| [`graphs/autobuild/tool/README.md`](graphs/autobuild/tool/README.md) | every autobuild option, and how the Codex backend differs |
| [`DECISIONS.md`](DECISIONS.md), [`retro.md`](retro.md) | why things are the way they are, and what shipped when |
