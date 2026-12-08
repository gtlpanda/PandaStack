# G4: one Claude launcher (contract)

The user chose this as G4's next piece after step 2 (D131). It is the Claude counterpart of CP-09 Part 2
(D129): core gets the one Claude `-p` argv builder and the one Claude spawner, and autobuild and /build-app
launch through them. Every launch keeps today's argv, environment, directory, stdio, process group,
tracking and exit codes.

## Today's launches

| Launch | Where | argv | Supervision |
|---|---|---|---|
| autobuild builder and review | `loop.mjs` runClaudeWork | `-p`, `--model`, `--max-turns`, `--max-budget-usd`, `--permission-mode dontAsk`, `--settings`, `--allowedTools`..., `--disallowedTools`..., `--strict-mcp-config`, `--append-system-prompt`, `--output-format stream-json`, `--verbose`, `--include-hook-events` | stdin /dev/null, no process group, no timeout, stdout to the log and stderr to `<log>.stderr` (default mode), exit code or 1, 127 when it cannot start; `track()` (stopped with the loop), `beforeLaunch`, `observeContextLaunch`, and run tracking (`withTrackedRun`) on the Claude backend |
| autobuild probe | `loop.mjs` runProbe | `-p "Reply with OK."`, `--model`, `--max-turns 1`, `--tools ""`, `--strict-mcp-config`, `--output-format stream-json`, `--verbose` | as the session, but both streams to one log, and no run tracking or context hook; env adds `CLAUDE_CODE_RETRY_WATCHDOG=0` |
| /build-app slice, hunt and final QA | `session.mjs` sliceArgs + runClaude | `-p`, `--model`, `--permission-mode bypassPermissions`, `--settings`, `--append-system-prompt`, `--output-format stream-json`, `--verbose` | stdin /dev/null, stdout to the log and stderr to `<log>.stderr`, pid file while it runs, timeout then SIGTERM and SIGKILL after 30 s (124), 1 after a signal, 127 when it cannot start; run tracking (`buildSessionTracking`) because the argv has `--settings` |
| /build-app native CLIs | `session.mjs` runChild | not Claude (node and its own args) | as above, in a process group of its own |
| /build-app probe | `session.mjs` probeUntilAvailable | `-p "Reply with OK."`, `--model haiku`, `--max-turns 1`, `--tools ""`, `--output-format stream-json`, `--verbose` | through runClaude, with no pid file, a fixed 5-minute timeout and no run tracking (no `--settings`) |
| hunt bench | `hunt/bench/run-bench.mjs` | as the slice, with its own prompt and system prompt | through session.mjs runClaude |
| autobuild final hunt (Claude backend) | `autobuild/tool/lib/bughunt.mjs` | the slice argv with `--max-budget-usd` appended after `--verbose` | through session.mjs runClaude, with the hunt's own timeout |

The first five Claude argv fit one flag order, so one builder can produce each exactly. The sixth, found by the
part B audit, puts its dollar cap at the end; part B builds it in the one order (the flag moves after `--model`).

## Part A: pins (this change)

`acceptance/codex-parity/g4-claude-launch-pins.test.mjs`, through the recording claude
`acceptance/codex-parity/g4-recording-claude.mjs`, 4 cases. It runs autobuild's three launches in a real
`autobuild run` and /build-app's through session.mjs, and pins:
- argv (prompts and paths shaped), directory, stdin (/dev/null exactly), no process group of its own (and a
  group of its own for runChild);
- the environment keys the launcher sets, for autobuild as composed by the loop; for /build-app, that the
  environment the caller gives reaches the child unchanged;
- where stdout and stderr go (separate logs; one log for autobuild's probe) and the logs' mode (the default
  mode until part B made them owner-only, D132);
- the pid file while a /build-app launch runs and its removal afterwards, including after a timeout;
- exit codes: passed through (3), 1 after a signal, 124 on timeout with the whole group ended, 127 with no binary.

The parent's own Claude and autobuild variables, the loop's limit overrides and the run-record store are
cleared for the test. The pins passed on main and pass through part B, with one deliberate amendment: the log mode.

Not pinned here: `track()` and stopping sessions with the loop (exit 130), `beforeLaunch`, `observeContextLaunch`,
run tracking and the environment composition (`buildEnv`), which part B keeps at the call sites; and the 30 s
SIGKILL grace and autobuild's 127, which part B moves into core (tested in g4-claude-exec.test.mjs). Tests that touch these exist
(tests/run-tracking.test.mjs, tests/decision-transport-receipt.test.mjs, graphs/build/tests/driver-codex.test.mjs),
but this file does not pin them for the Claude launches. The hunt bench's argv is checked in Part B against
today's literal in run-bench.mjs.

## Part B: the move (done, D132)

- `core/skills/native-runtime/claude-exec.mjs`: `claudeExecArgs` builds every row's argv in the one order;
  `runClaudeExec` spawns and supervises with stdin from /dev/null, with options for a process group, an
  optional timeout and grace, and one or two logs; pid files and session tracking stay with the callers
  (onSpawn). It shares the process supervision (`supervise.mjs`) with `runCodexExec` rather than copying it.
- autobuild's runClaudeWork, runProbe and final hunt, and session.mjs's sliceArgs, runClaude, runChild and
  probe, build and spawn through it; the bench's argv comes from `claudeExecArgs`, with a test that it equals
  today's.
- Any visible change is declared in the PR and in DECISIONS.md.
