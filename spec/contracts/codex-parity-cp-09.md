# CP-09: autobuild and bughunt on the shared Codex launcher (regression matrix first)

> **Superseded in part (2026-12-29).** The owner ordered: "Remove that safety rule."
> No longer in force: where the shared wait is described, that /build-app records `provider-refusal.json`
> when its availability probe is declined. The wait still ends at once, and that run still ends with exit 3.

Part of the Codex parity completion matrix (spec/codex-parity-completion-matrix.md, batch CP-09,
offerings autobuild and bughunt). The matrix calls CP-09 a parity regression matrix ("retain working
native entrypoints and same graph/gates; full matrix of stage failure, capability limits and no Claude
fallback"). The roadmap (docs/roadmap/codex-parity-priority.md) and earlier contracts (cp-02a, cp-02b)
also make it the batch that moves autobuild and the hunt onto the shared launcher. D128 takes both
readings, in two parts, matrix first. Each feature is built by hand on its own branch, test before code.

Wiring proof, not runtime certification: every test runs a stand-in codex. No live provider call.

## Decisions (D128, user, 2026-12-06)

1. Both readings, in two parts. Part 1 adds no launcher change. Part 2 migrates.
2. Hand-built, test before code. The installed `autobuild` runs from this checkout, so autobuild does not
   build the change to its own launcher.
3. Each caller keeps the Codex flags it has today, pinned by CP-09a. In particular no autobuild or hunt
   step gains `--ignore-user-config`: it stops user hooks from running (retro 83), and the Codex review
   gate is a user hook (`~/.codex/hooks.json`). Making the flag a choice is part of the Part 2 launcher work.
4. Claude-only dollar and turn caps on a Codex run are reported once at launch as not enforced on Codex;
   they are not a refusal, so existing configs keep running. Dollars on Codex are shown as unknown.
5. Merge authority as in D126: a part's PR merges once its hunt passes and CI is green.

## Part 1

### CP-09a regression matrix (acceptance/codex-parity/cp-09a-regression-matrix.test.mjs)

An autobuild run against `cp-09a-recording-codex.mjs`, which records each launch's argv and a fixed list
of env keys, fails the launches of one chosen role, and otherwise runs autobuild's fake codex unchanged. `claude` is
`cp-09a-claude-tripwire.mjs`, which records any launch. Effort and concurrency are set by the test, not
read from the machine.

- Exactly these steps launch, each with an exact argv (paths normalised): builder, review, probe (autobuild's `codexArgs`); impact-mapper,
  hunter, skeptic, reproducer (the hunt's `nativeLeafArgs`). The configured models reach the step that
  owns them: builder and review the main model, probe the probe model, hunt leaves the subagent model.
  No step passes `--ignore-user-config`.
- Every one of those steps gets `PANDASTACK_PROVIDER=codex` and `AUTOBUILD_BACKEND=codex`, and never the
  parent's `CODEX_THREAD_ID`, even when the parent sets `PANDASTACK_PROVIDER=claude`. autobuild's own steps
  launch in the order builder, probe, builder, review for a usage limit then a build.
- A failed impact-mapper, hunter, skeptic or reproducer ends the run with exit 12, logs
  `Native hunt <label> failed`, records no finished review, and never prints done. A failed repairer or
  fix-verifier (Linux only: a reproduction needs namespace isolation) records no finished review, and no
  `bughunt: fix F1` commit or repaired file reaches the branch.
- A builder that keeps failing stops at the no-progress limit (exit 2).
- No case launches Claude.

Found by this test and fixed with it: hunt leaves inherited the parent's `PANDASTACK_PROVIDER`
(native-runner.mjs built their env without it), so a parent or project pin of `claude` told a Codex leaf
it ran on Claude. Builder sessions already set it (graphs/autobuild/tool/lib/codex.mjs).

### CP-09b core owns the Codex result reader and the model map

`readCodexResult` and `codexModel` move into core/skills/native-runtime/ unchanged; the autobuild paths
re-export them. A guard test fails when a file under core/ imports from graphs/, beyond the two imports
of run-records/doctor.mjs (autobuild's config resolver and Codex install finder; moving them is G8), a list
that may only shrink. Amended pins: acceptance/phase1/p1-06.test.mjs and tests/run-followup.test.mjs copy
config.mjs with a fixed file list, which now includes core/skills/native-runtime/codex-models.mjs. Unifying the three Codex
usage readers is out of scope: every real builder log seen (3, 2026-12-05) has one `turn.completed`, so
the readers agree on all observed data and multi-turn behaviour is untested.

### CP-09c dollars on Codex are unknown

Test: acceptance/codex-parity/cp-09c-codex-dollars.test.mjs. A Codex run that reaches `maxIterations` ends
with `(Codex: dollars unknown; tokens from R of S builder sessions: input X, output Y)`, never an estimated
`$0.00` (completion-matrix observability regression `codex-unknown-dollar-total`). A session with no usage
record is counted in S but not in R, so its tokens stay unknown rather than zero; with none reported the line
says `no builder session reported tokens`. The per-iteration summary already printed tokens. The Claude total
is unchanged. `maxTurns`, `maxBudgetUsd`, `bughuntBudgetUsd`, `reviewMaxTurns` and `reviewBudgetUsd` set in
autobuild.json, or `maxTurns`/`maxBudgetUsd` set through their env names, are named once at launch as
`Not enforced on Codex: key=value (source), ...` (decision 4); built-in defaults are not named. `autobuild init
--backend codex` writes none of these caps into a new project's autobuild.json (`autobuild init` for Claude still
writes `maxTurns: 200` and `maxBudgetUsd: 50`), so a fresh Codex project prints no notice. `inspectOffering` (CP-01d)
still fails `controls` with `UNSUPPORTED_CONTROL` for the same caps: it is a strict readiness report with no
production caller, while `autobuild run` goes ahead and names them. `totalBudgetUsd` stays a
refusal before any session, as today. An env value is named as written (`maxTurns=abc`). The cap list is the
one `inspect-offering` uses, moved into core/skills/native-runtime/claude-only-controls.mjs (inspect-offering
re-exports `CLAUDE_ONLY_CONTROLS`). Only a nonnegative integer counts as a reported token count. Only
autobuild's terminal output carried a Codex dollar figure; no run record or JSON output has one. Amended pins:
the p1-06 and run-followup copy lists also gain claude-only-controls.mjs.

### CP-09d one wait loop

Test: acceptance/codex-parity/cp-09d-one-wait.test.mjs, plus one case in graphs/build/tests/driver-codex.test.mjs.
One wait loop, `waitUntilAvailable` in core/skills/native-runtime/limits.mjs (re-exported by autobuild's
limits path): it probes every `probeEveryMinutes` until the probe works, a probe reports a reset within the
budget, the budget runs out or `stopped()` is true, and resolves to `{ ok, refused, ms }`. Each caller supplies
its own probe as `probe()` resolving to `{ code, result }` and keeps its own probe command: autobuild's loop
(Claude with `probeModel`, or Codex `role: probe`) and /build-app's `probeUntilAvailable` adapter (Claude Haiku,
or the Codex probe session), whose signature is unchanged; its success line gains autobuild's "; resuming". A provider refusal ends the wait at
once in both: autobuild exits 15 as before; /build-app now records `provider-refusal.json` and brakes (exit 3),
where it used to keep probing until the wait cap. The guard fails if any non-test source outside core probes in
a loop of its own (it looks for the loop's `probing again in` line) or defines `waitUntilAvailable`.

## Part 2 (D129: launcher only)

Part 2 ends with one Codex argv builder (core's `codexExecArgs`) and one Codex spawner for autobuild and
/build-app (core's `runCodexExec`). Every launch keeps today's exact argv, prompt and env, pinned by cp-09a
and cp-09e.

### CP-09e1 /build-app's launches are pinned (acceptance/codex-parity/cp-09e-launch-pins.test.mjs)

/build-app reaches Codex through autobuild's `runCodex`, so it moves with autobuild, and the cp-09a matrix does
not cover it. Pinned before the move: the slice session's exact argv (with its report and schema files), its
prompt (the slice prompt, then /build-app's rules in place of autobuild's), and its env; the probe's argv
(read-only, probe model, effort high), prompt and env. Neither passes `--ignore-user-config` or gets the
parent's `CODEX_THREAD_ID`. The driver's pid file names the session before its prompt is written. The cp-09a
recording codex now also records the prompt it received and that pid-file check (`CP09_PIDFILE`).

### CP-09e2 autobuild and /build-app launch through core

`codexArgs` builds its argv with `codexExecArgs`, and `runCodexWork` spawns with `runCodexExec`. Core gains:
- `ignoreUserConfig` (boolean, default true): false leaves `--ignore-user-config` out. Existing callers are
  unchanged; cp-02a's "no off switch" case is amended to the default plus the explicit off.
- `onSpawn(child)`, called once right after spawn and before the prompt is written. It may return a callback
  that receives the prompt write's result. autobuild's session tracking, /build-app's pid file and the
  context receipts (`observeContextLaunch`) use it.
Visible changes: autobuild's session logs become 0o600; a spawn that throws resolves 127 instead of
rejecting; a fractional session timeout is rounded up to whole milliseconds; `beforeLaunch` runs before the
log files are opened, so a decision gate that refuses leaves no empty log; a Codex `codex.reasoningEffort`
that is not a lowercase word is refused when the config loads (Codex refused it at launch before). A missing
`maxConcurrentSubagents` is still an error, never a dropped flag.

### CP-09f the hunt builds its argv with core

`nativeLeafArgs` calls `codexExecArgs` with `skipGitRepoCheck: true`, `ignoreUserConfig: false` and a new
`outputSchemaFirst: true`, which puts `--output-schema` before `--output-last-message` as the hunt passes them
today. The hunt keeps its own spawner, orchestration, failure handling, artifacts and runner step.

Dropped (D129): a host-command leaf in the native runtime, and the hunt on `createNativeRuntime`. They would
change the hunt's exit codes 8/9/10/12, per-step cwd and env, artifact names, and the runner refusal cp-02c
pins.

Out of scope: the Claude-side duplicates (two `claude -p` argv builders, two Claude spawners, two result
readers), left for a later G4 part.
