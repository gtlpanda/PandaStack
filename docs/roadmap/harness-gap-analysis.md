# Harness gap analysis against Anthropic's engineering posts

Status: draft for review, updated 2026-12-05 for branch `codex/eval-loop-prototype`, which
starts G1. Nothing else here is built. The owner's three direction decisions are at the end.

Purpose: rank where PandaStack falls short of what Anthropic has published about agent
harnesses, then show how closing those gaps sets up the next two goals:

- **Goal 1:** model-agnostic and dynamic. Run Claude, Codex, open-weight models, OpenRouter
  and others, and choose the model per task.
- **Goal 2 (scope set by the owner, 2026-12-05):** PandaStack stays an engineering harness. A
  separate agent will later extract its core, so dedicated harnesses for marketing, customer
  support and similar work can be built from it. The team kit belongs in those harnesses, not here.
  For PandaStack, goal 2 means **keeping the core cleanly extractable**.

Evidence key: **[V]** I re-checked it in the repo or the source this session. **[S]** A subagent
reported it and I have not re-checked it. Every post was tested on Claude, so whether a
lesson carries over to Codex, open-weight models or OpenRouter is an untested hypothesis.

## Sources

Read in full: [Effective harnesses for long-running agents](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents)
(2025-11-26), [Harness design for long-running apps](https://www.anthropic.com/research/harness-design-long-running-apps)
(2026-03-24), [Managed Agents](https://www.anthropic.com/research/managed-agents) (2026-04-08),
[Building a C compiler with parallel Claudes](https://www.anthropic.com/research/building-c-compiler)
(2026-02-05), [Demystifying evals for AI agents](https://www.anthropic.com/research/demystifying-evals-for-ai-agents)
(2026-01-09), [The components of agent memory](https://www.anthropic.com/research/components-of-agent-memory)
(2026-11-06).

Read in full by a subagent, which checked every quote against the source text:
- Building effective agents
- Effective context engineering
- Writing tools for agents
- Agent Skills
- Advanced tool use
- Code execution with MCP
- How we contain Claude
- Claude Code auto mode
- Infrastructure noise

## What PandaStack already does well (keep it)

| Practice in the posts | PandaStack | Evidence |
|---|---|---|
| A JSON feature list that agents may only flip to `passes` | `features.json` plus frozen paths and a tamper check | `autobuild/tool/templates/autobuild.json` `frozen`; `loop.mjs:440-444` [V] |
| A script decides "done", not the agent | Reruns the feature's tests after the session and reverts `passes` | `loop.mjs:458-470` [V] |
| A separate, skeptical evaluator | The hunt skeptic sees only the claim, not the hunter's reasoning, and refutes only with evidence; missing a real bug "costs about twice as much as a false alarm" | `graphs/hunt/agents/skeptic.md:9-11,34` [V] |
| Git commits as checkpoints, plus a progress file | `feat(<id>):` commits and progress entries | `loop.mjs:457` [V] |
| Hard stop conditions | Iteration cap, no-progress counter, budget, round caps, stuck signatures | `loop.mjs:571-580`; `harness-repair.js:335-379` [V] |
| Workflows where code routes and agents are leaves | Six Workflow graphs | `dev-build.js:17` [V] |

## Ranked gaps

### G1. Eval harness that compares configurations (in progress, offline only)

- **Posts:** Evals: "teams without evals face weeks of testing while competitors with evals can quickly determine the model's strengths… and upgrade in days." Infrastructure noise: "differences below 3 percentage points deserve skepticism until the eval configuration is documented and matched." Apps: "removing one component at a time and reviewing what impact it had."
- **Before the branch:** `graphs/hunt/bench` had truth files, cost, true and false positives, and a `--model` flag (`run-bench.mjs:26`). It ran one trial per case, covered only `/bughunt`, and recorded no environment configuration [V].
- **Now on `codex/eval-loop-prototype`:**
  - **Runs today** [V, 19/19 tests pass]:
    - a calibration runner with five synthetic cases (`scripts/evals/runner.mjs`, `cases.json`), where the grader keeps the expected output and never trusts the candidate's own claims
    - one real past bug, replayed between pinned before and repair commits, with an external oracle (`scripts/evals/replay.mjs`)
    - unknown cost and token counts kept as `null`
    - every scheduled trial counted in the denominator
  - **Specified but not built** (`spec/contracts/eval-loop.md`; all three `passes: false` in `features-eval-loop.json`) [V]:
    - EV-01 versioned trial records
    - EV-02 paired comparison, matched by `(caseId, trialIndex)`, with quality-first decisions: any paired loss rejects, and an efficiency ratio counts only once quality holds
    - EV-03 repeated suites and a CLI
  - **Fixed this session:** `replay.mjs` gave Node's `--allow-fs-read` an unresolved temp path. On macOS `tmpdir()` is a symlink, so the oracle couldn't load the candidate, and 2 of 17 tests failed. The workspace path is now resolved, and `tests/eval-replay-tmpdir.test.mjs` reproduces the old failure on any OS.
- **Still open, by the branch's own docs and these posts:**
  - **Coverage:** a 20-case corpus with 8 held-out cases stored outside the candidate's reach; today there is 1 real case (`docs/evals/README.md`).
  - **A live adapter:** a bounded live pilot for baseline numbers.
  - **Structured configuration on each trial:** EV-01 identifies the setup only through a `strategy` string. It has no `provider`, `model`, `effort`, harness-profile or resource fields, which goal 1 and the infrastructure-noise post need. Recommend adding them in a later schema version rather than changing the frozen contract.
  - **Separate infrastructure failures:** `environment_error` exists; there is no plan yet to spread runs across days.
- **Unblocks:** goal 1 (choosing a model per task needs per-task-type data), G2, and goal 2 (every new team needs an eval suite).
- **Remaining effort:** medium (corpus, live adapter, configuration fields), on top of EV-01..03.

### G2. Nothing measures which parts of the harness still earn their cost

- **Posts:** Apps: "every component in a harness encodes an assumption about what the model can't do on its own… [they] can quickly go stale." "The evaluator is not a fixed yes-or-no decision." Managed Agents: on Opus 4.5 "the resets had become dead weight."
- **PandaStack:** Stages can be switched (`approval`, `plan`/`planApproved`, `claudeGate`, `finalReview`, `reviewEvery`, gate scope, `--skip-browser`) [V], but no run measures what each one adds [V].
- **Correction:** earlier in this conversation I said "every stage always runs." That was wrong. The real gap is that nothing measures them.
- **Unblocks:** goal 1. Different models probably need different harness settings (untested).
- **Depends on:** G1. EV-02's paired comparison is the tool for this: arm A with the stage on, arm B
  with it off. It needs a live adapter before it can measure a real harness change.

### G3. Evaluators only accept code evidence

- **Posts:** Evals: model-based graders with rubrics, "closely calibrated with human experts," with each dimension graded by "an isolated LLM-as-judge" and the option to answer "Unknown." Apps: few-shot calibration, a hard threshold per criterion, and a tuning loop of "read the evaluator's logs, find examples where its judgment diverged from mine."
- **PandaStack:** "A criterion with no test is `UNMET`" (`dev/agents/acceptance-auditor.md`). The skeptic and the qa-auditor work from code paths. No agent has few-shot examples or a rubric [V]. For engineering that is mostly right.
- **Priority now low for PandaStack.** Since the scope change, this matters mainly to the harnesses built from the extracted core: marketing copy and support replies have no tests. Inside PandaStack, a rubric grader would only add judgment that tests can't give, such as code quality or design review (the evals post pairs unit tests with an `llm_rubric` for code quality).
- **For the extraction:** the grader interface should not assume "evidence = a passing test", so a derived harness can plug in rubric graders. See G8.

### G4. Usage-limit and launch handling is duplicated and has drifted

- **Posts:** Managed Agents puts stable interfaces between session, harness and sandbox: "the harness also became cattle," and it resumes with `wake(sessionId)`.
- **Usage limits:**
  - **Fixed (Phase 0, 2026-12-05):** build's copy of `limits.mjs` said "Ported verbatim" but had drifted from autobuild's: no provider-refusal kind, a narrower auth pattern, no raw `usage_limit_reached` [V]. There is now one copy, `core/skills/native-runtime/limits.mjs`; autobuild's path re-exports it, and a test fails if a second definition appears. Tested: build treated Claude's `Failed to authenticate. API Error: 403` and Codex's `401 Unauthorized` as ordinary slice failures, not auth. The earlier worry that build missed Codex usage limits was wrong: Codex prints `You've hit your usage limit`, which build's pattern already matched (an existing test proves it).
  - The Workflow graphs don't handle usage limits at all: `runNode` turns a failure into `null` and the graph escalates (`harness-repair.js:141-147`) [V]. Since G4 step 2 (D131) a native leaf stopped by a usage limit, login or billing problem at least says so: the escalation reads `LEAF_FAILED (USAGE_LIMIT)` with what to do, where it used to be an anonymous `LEAF_FAILED` [V]. Since D133 a graph-host run (/dev, /blueprint, /release-pr, the QA loop) pauses at a usage limit instead (exit 3 `USAGE_LIMIT_PAUSED`), and running the same invocation again sends only what had not returned; /dev resumes that way, while the QA loop, /blueprint and /release-pr start the stage over [V]. Since D135 the host also waits for the reset by itself (every 30 minutes, up to 26 hours) and runs the same invocation again [V, on fakes]. Not covered: /release-pr's `land` (its merge marker refuses the resent merger), /build-app past its 6 h session timeout, and live Codex limit behaviour (untested). Security-audit's journal, the native hunt and the Claude Workflow path are unchanged.
- **Launching:** Codex argv was built in three places (autobuild `codex.mjs`, the hunt's `native-runner.mjs`, core `codex-exec.mjs`); after CP-09e2 and CP-09f only core's `codexExecArgs` builds it, and autobuild and /build-app spawn through core's `runCodexExec`. The hunt keeps its own spawner (D129) [V]. The two `probeUntilAvailable` wait loops (`loop.mjs`, build's `session.mjs`) became one `waitUntilAvailable` in core (CP-09d); each caller still has its own probe command [V]. The two Claude result readers (autobuild `loop.mjs`, build's `session.mjs`) and their "only error channels" verdict became one in core, `claude-result.mjs` (G4 step 1) [V]. The Claude `-p` argv builders and spawners became one in core too, `claude-exec.mjs`, on a process supervisor shared with Codex (`supervise.mjs`, D132) [V].
- **Planned work:** CP-09 under D128 and D129 (spec/contracts/codex-parity-cp-09.md). Part 1 is merged; Part 2 makes core's `codexExecArgs` the one Codex argv builder and `runCodexExec` the spawner for autobuild and /build-app, while the hunt keeps its own spawner and orchestration. "The five duplicated pieces" was never listed; the survey for D128 found three Codex argv builders and process supervisors, two wait loops, two Claude `-p` argv builders and spawners, and two Claude result readers [V].
- **Unblocks:** goal 1. Every new provider would otherwise add another copy.
- **Rough effort:** medium.

### G5. The provider layer is shaped around Claude and Codex

- **Posts:** Managed Agents: "We're opinionated about the shape of these interfaces, not about what runs behind them."
- **PandaStack:**
  - The native runtime's leaf contract is already neutral: `{selection:{provider,model,effort}, profile}` in, a `returned`/`failed` envelope with a matching receipt out (`runtime.mjs:16-42`) [V].
  - Around it, much is fixed:
    - Codex is the only provider [S].
    - Provider lists in at least six files allow only `claude|codex` [S].
    - Claude aliases are written into agent frontmatter and workflow node literals for Claude. Codex used to map them through a hardcoded table (`core/skills/native-runtime/codex-models.mjs`, moved from autobuild's config by CP-09b) [V]. Since G5.1 (D136, D137) every Codex path takes its models from the `codex` block of `agent-config.json`: native leaves and security-audit by agent type; autobuild, /build-app, the hunt and `autobuild init` through launch settings and one projectless helper. A Claude name a user types maps to a fixed role of that block, and no code file names a Codex model id [V].
    - Autobuild and the build driver bypass the runtime entirely [S].
- **Correction (2026-12-05): not a live defect.** All 13 `Unknown model gpt-6.1-sol` entries in DECISIONS.md were written 2026-11-10 and 11 (git blame); "last edited 2026-11-22" was the file's date, not the error's. The cause was found and tested then (retro 47): a stale Codex 0.154.0 first on PATH rejects `gpt-6.1-sol` for `spawn_agent`. Rechecked on Codex 0.173.0: a builder launched with autobuild's own arguments spawns a `gpt-6.1-sol` subagent (default and explicit model) and gets its reply, and three real builders on 2026-12-05 did the same. Open from retro 47: a lone outdated Codex is only logged, not refused.
- **Cheap path to open-weight models:** Codex CLI already supports custom `model_providers` (`base_url`, `wire_api="responses"`), OpenRouter (OpenRouter's Codex cookbook) and local Ollama or LM Studio servers (Codex config docs) [V, docs only]. PandaStack already points `codex exec` at a custom endpoint for its preflight (`codex-source-only.mjs:195-198`) [V]. So open-weight models can likely arrive as provider profiles, without writing an inner agent loop. Untested: how well open-weight models handle tool calls through Codex. Since G5.2a (D138), `agent-config.json` can name Codex endpoints, and a graph-host run can choose one. Its leaves then send `-c model_provider` overrides, and the checkpoint binding pins the endpoint and its URL. A real Codex 0.173 ran a leaf on a loopback fake endpoint and sent no credential [V] (docs/evidence/codex-endpoint-probe-2026-12-09.md). The wrappers, autobuild and the other paths follow in G5.2b and G5.2c, keys in G5.3.
- **Unblocks:** goal 1.
- **Rough effort:** medium to large.

### G6. Handoff files grow without limit

- **Posts:** Context engineering: "the smallest set of high-signal tokens." Memory: "the top layer of the memory hierarchy has to stay relatively small"; consolidation (dreaming) checks notes against transcripts.
- **PandaStack:**
  - The template session prompt says "Read CLAUDE.md, SPEC.md, features.json, PROGRESS.md" (`autobuild/tool/templates/autobuild.json`) [V].
  - Progress files are append-only. This repo's `PROGRESS.md` is 2,577 lines (198,040 bytes), and the active `PROGRESS-ci-optimizer.md` is 786 lines (50,474 bytes) (`wc -lc`) [V].
  - Nothing consolidates them or keeps a small index.
- **Unblocks:** goal 1 (every model pays the same context cost), and harnesses built from the core, where long-running teams build up memory indefinitely.
- **Rough effort:** small to medium.

### G7. Credentials can be reached from agent sessions

- **Posts:** Managed Agents: "make sure the tokens are never reachable from the sandbox." Containment: "if credentials never enter the sandbox, they can't be exfiltrated."
- **PandaStack:** `buildEnv` keeps `CLAUDE_CODE_OAUTH_TOKEN` and related variables for child sessions (`build/.../driver/proc.mjs:13-17`) [V], which run under `bypassPermissions` [S].
- **Existing mitigations:** guard hooks, autobuild's tool allowlist, and a deny list for `curl`/`wget`/`npx` (`loop.mjs:702`) [V].
- **Untested:** whether an agent can actually read the token.
- **Stakes rise in harnesses built from the core:** CRM, email and helpdesk tokens. Putting the fix in the core means each derived harness inherits it.
- **Rough effort:** medium (a proxy or vault pattern).

### G8. The core can't be extracted cleanly yet

- **Posts:** Managed Agents: "a system with general interfaces that allow many different harnesses"; "We're opinionated about the shape of these interfaces, not about what runs behind them." Agent Skills: capabilities are composable and added by domain.
- **PandaStack:**
  - **Fixed (G8, 2026-12-07, D130):** `core/` no longer imports from `graphs/` [V]. The managed-launch settings (`launch-settings.mjs`: backend, models and their sources, binaries, Codex session settings, concurrency, `resolveSettings`), the Codex install finder and the run-record adapters moved to `core/skills/native-runtime`; the doctor (`inspectDoctor`) moved to `graphs/autobuild/tool/lib/doctor.mjs`; `run-records` keeps records, store and tracking and imports only itself and `scripts/`. The move also removed a hidden catalog cycle: native-runtime depends on run-records, and the doctor in run-records reached native-runtime's model map through autobuild's config. `classifyOutcome` (Phase 0), `readCodexResult` and `codexModel` (CP-09b) moved earlier; `acceptance/codex-parity/cp-09b-core-owns-codex.test.mjs` now allows no core-to-graphs import at all.
  - The run-record schema only accepts `workflow: autobuild|build-app|session` and `backend: claude|codex` (`run-records/records.mjs:73-74`) [V].
  - Core-looking pieces live inside engineering graphs: usage limits, launchers and guard rules (G4) [V/S].
  - Engineering assumptions sit in shared pieces: `verify` detects the code stack, and harness-repair routes on the VERIFY line [S].
- **Unblocks:** goal 2. The extracting agent should find one dependency direction, from graphs into core, and closed lists turned into registries.
- **Rough effort:** medium. Much of it overlaps G4 and G5: moving limits, launchers and model mapping into core fixes most of the imports.
- **Guard (in place since CP-09b):** `cp-09b-core-owns-codex.test.mjs` fails when `core/` imports from `graphs/`; its exception list is empty since G8.

## Measure, then keep or remove (all untested)

Each item below encodes an assumption that a newer model may no longer need. Run each through G1 with
the item on and off, per model, before changing anything.

1. **A fresh session per feature (context resets).** Earlier in this conversation I called this a
   match with Anthropic's practice. The later post dropped resets on Opus 4.5, so it's an ablation
   candidate, not a settled practice.
2. **One feature per session.** The apps post removed sprint decomposition on Opus 4.6.
3. **The advisor's plan gate and the acceptance auditor**, where tests already gate the work.
4. **Review cadence** (`reviewEvery`).
5. **Long restriction prompts:** this repo's session prompt is 1,943 characters (`autobuild.json:458`) [V].

## How this sets up the goals

- **Goal 1, in order:**
  1. Finish G1 offline (EV-01..03 on the branch).
  2. G4: one launcher and one limits module.
  3. G5: provider profiles behind `runLeaf`, with model ids in config instead of aliases in files.
  4. A live G1 adapter and the trial configuration fields, run through a separately approved
     bounded pilot.
  5. G2: a harness profile per model.

  Routing then picks per role or task type from eval data. See DECIDED-1.
- **Goal 2 (inside PandaStack):** make the core extractable: the G8 import guard, then G4 and G5,
  which move most core-looking code into `core/`. Then registries in place of closed lists (run-record
  workflows, backends, providers), and a grader interface that isn't tied to tests (G3).
- **For the extracting agent, a hand-off note.** The derived harnesses' "team kit" would add, per
  the posts:
  - skills as the unit a team adds (Agent Skills post)
  - tools shaped around workflows, not wrappers of an API (Writing tools post)
  - one policy template with per-team slots (auto mode post)
  - rubric graders (G3)
  - hard containment for non-technical operators (Containment post)

  `graphs/seo` and `core/skills/gtm-brief` are marketing pieces that may move out with the extraction.

## Owner decisions (all three decided 2026-12-05)

- **DECIDED-1 (owner, 2026-12-05). Routing happens before the run and never switches mid-run.** It
  sits under the "no provider fallback" rule (SPEC.md, `ROADMAP.md:50-51`, DECISIONS D19), which
  stands. The model is chosen and recorded before the run, from config and eval data. A failure stops
  and reports; it never retries on another model. This fits the eval branch, which keeps "model routing…
  automatic promotion, and paid benchmarks" unlaunched until a bounded live pilot exists
  (`docs/evals/README.md`) and treats `eligibleForReview` as "never… automatic promotion"
  (`spec/contracts/eval-loop.md`, EV-02).
- **DECIDED-2 (owner, 2026-12-05).** PandaStack stays engineering-only, so `ROADMAP.md:7-8` stands.
  Marketing, support and similar work go into separate harnesses built from an extracted core.
- **DECIDED-3 (owner, 2026-12-05). PandaStack stays loop-less.** It reaches open-weight models and
  OpenRouter by driving existing agent command-line tools (Codex `model_providers`) behind `runLeaf`,
  rather than writing an inner loop. Still untested: how well open-weight models call tools through
  Codex. The first live pilot has to measure that before any routing depends on it.
