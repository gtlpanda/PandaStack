# G4: pause a native run at a usage limit, and resume it (D133)

Owner decisions (2026-12-07): 1A pause and resume the same run, not a wait inside a
leaf; 2A graph-host runs first; 3A the CLI side waits, then resumes. This contract is
Part 1, pause and resume. Part 2, waiting automatically, comes in its own pull request
(below).

## Scope

- **In:** native runs through `core/skills/native-runtime/graph-host.mjs`, which are
  `/dev` (`dev-native.mjs`), `/blueprint` (`blueprint-native.mjs`), `/release-pr`
  (`release-native.mjs`) and the QA loop (`qa-loop.mjs`, which /build-app's final QA
  uses on Codex). They all keep their checkpoints in the CP-02d file store.
- **Out:**
  - security-audit, which wires the runtime to its own dispatch journal;
  - the native bug hunt, whose own runner (D129) exits 8 at a usage limit;
  - the Claude Workflow path, where the Workflow tool's own resume applies;
  - autobuild sessions and /build-app slices, which already wait and retry;
  - `AUTH` and `BILLING`. A person has to act on those, so they stay failed leaves
    with D131's hints.

## Before

A Codex leaf stopped by a usage limit returns the failed envelope
`{outcome:'failed', code:'USAGE_LIMIT', usage, receipt}`.
1. The file store settles it as a `failed` row.
2. The graph escalates with D131's hint, and the host exits 0.
3. Running the same invocation again replays the failure with zero provider calls
   (CP-02e "Resume").
4. A new invocation sends every leaf again.

## After (Part 1)

### Store (`checkpoint-store.mjs`)

- **New row state `deferred`.**
  - The row is `{version, callId, binding, state:'deferred', completion}`.
  - `completion` is the failed envelope; its `outcome` is `failed` and its `code` is
    `USAGE_LIMIT`.
  - A `deferred` row whose completion is anything else is `CORRUPT` on every method.
- **`settle(callId, completion)` on a `prepared` row, when the completion is
  `failed` with code `USAGE_LIMIT`:**
  - It writes `deferred`.
  - It resolves `{state:'paused', blockers:['paused_usage_limit']}`, a fresh object
    on every call.
  - Every other completion is settled as before and resolves `undefined`.
- **`settle` on a `deferred` row:**
  - With a canonical-equal completion it resolves the same pause again.
  - With any other completion it rejects with `CONFLICT`.
- **`reserve(binding)` on a `deferred` row:**
  - With an equal binding it rewrites the row as `prepared` (same binding; the
    deferred completion is dropped) and resolves `{state:'dispatch'}`: the call is
    sent again.
  - With a differing binding it rejects with `CONFLICT`, as for every state.
- **`uncertain(callId)` on a `deferred` row:** changes nothing (only `prepared` moves).
- **Operator API (CP-05a):**
  - `inspectCheckpoints` lists a `deferred` row with code `USAGE_LIMIT`.
  - `failHeldCheckpoint` refuses it with `NOT_HELD`: a deferred call is not held, and
    the next run sends it again.

### Runtime (`runtime.mjs`)

- `paused_usage_limit` joins the allowed pause blockers. The full set is
  `paused_budget`, `paused_uncertain`, `paused_usage_limit` and `report_stale`, still
  sorted and unique.
- Nothing else changes. The settle reply already pauses the run (`scope.pause`):
  - no new leaf starts;
  - leaves already running finish and settle;
  - the deferred leaf still reaches the graph as `LEAF_FAILED (USAGE_LIMIT)`;
  - `run()` rejects with `CONTROL_PAUSED` and the blockers after the graph returns,
    so the graph's own result is never kept.

### Host (`graph-host.mjs`)

- **`CONTROL_PAUSED` with blockers exactly `['paused_usage_limit']`:**
  - It is exit 3 with code `USAGE_LIMIT_PAUSED`.
  - No `result.json` is written by this invocation, as for every exit 3.
- **Any other `CONTROL_PAUSED`** stays exit 3 `CONTROL_PAUSED`. The file store never
  produces one.
- **Resume:** running the same invocation in the same run directory replays every
  finished leaf and sends each deferred leaf again.

### The four CLIs

They already pass a host exit 3 and its code through unchanged. The QA loop
(`qa-loop.mjs`) gets one new rule: it drops its in-flight invocation on this code.

| CLI | On `USAGE_LIMIT_PAUSED` | How to resume |
|---|---|---|
| `/dev` | prints the `invocationId` | after the reset, the same args file with that `invocationId` |
| QA loop | drops its in-flight invocation (new rule; it keeps one only to protect a held call, and a pause holds none) | none: the next QA loop run starts the QA over |
| /build-app | brakes on the QA loop's exit 3, naming the code | `/build-app resume` runs the final QA over |
| `/blueprint`, `/release-pr` | stops | none: each run mints a new invocation (`blueprint-native.mjs` and `release-native.mjs:185-188`; blueprint's SKILL.md says a stage is never resumed), so the stage starts over |

Each SKILL.md names the code and the step (/dev, /blueprint, /release-pr, /build-app; the QA loop has none).

Why the QA loop starts over: /build-app sets the final QA's tree aside (`setAside`) when
the loop exits without a report, and `/build-app resume` rebuilds `slice/final` from
integration. Resuming the paused invocation there would replay finished fixes whose edits
are not on that tree, so a run could report a fix that is not in the code. Part 2's
in-process wait keeps the tree, so it will resume.

## Declared changes (D133)

- **The run pauses.** A graph-host run that meets a usage limit exits 3
  `USAGE_LIMIT_PAUSED`. It used to exit 0 with an escalated graph result. On those runs
  the graph's escalation, which carried D131's usage-limit hint, is no longer written.
- **The rerun continues.** Running the same invocation again sends the usage-limited
  leaf again instead of replaying its failure. The leaves before it replay as before.
- **Partial work.** On `/dev`, a leaf that hit the limit part-way through a writable
  session is sent again, with the same prompt, on the tree it left. This matches
  autobuild's retry of a feature. The QA loop starts over instead (above).
- **A crash between the re-dispatch and the provider.** The reserve rewrites a deferred
  row `prepared` before the provider is called. A crash in that window leaves a held
  row: the next run is `CHECKPOINT_UNCERTAIN`, and the operator's `fail` closes a call
  that was never sent. The same window exists for every new row.
- **Older run directories.** A USAGE_LIMIT row written before this change stays `failed`
  and still replays; there is no migration.
- **Usage.** The deferred attempt's `usage` is not kept once the call is sent again.
- **Contracts amended** (each clause gets an "Amended by D133" note):
  - CP-02d: the state list, the settle reply, the reserve table, and "never `paused`";
  - CP-02e: the exit-3 codes, Resume, and "no pause control";
  - CP-05a: the inspected states and the `NOT_HELD` rule;
  - CP-05b: `NOT_HELD` for a deferred row; CP-05d: the QA loop drops its in-flight
    invocation on `USAGE_LIMIT_PAUSED`; native-runtime-executor: a store may defer a failed
    USAGE_LIMIT envelope;
  - security-audit-native-checkpoints (where the runtime's pause is specified): the
    allowed blockers.
  - CP-02g needs no note: its "settled as failed, so the same invocation replays it"
    is about `PROMPT_TOO_LARGE`, which stays a failed leaf.

## Part 2: the host waits, then resumes in-process (owner decision 2A, 2026-12-08)

`runGraphHost` waits for the reset itself, so no CLI changes.

- **The loop:**
  - After an attempt that ends `USAGE_LIMIT_PAUSED`, the host closes that attempt's
    runtime and the store, which releases the run lock. A crash or kill during the wait
    therefore holds nothing: no lock, and no prepared row.
  - It sleeps `limitWait.everyMs`, reopens the store, and runs the same invocation again
    in a new runtime.
  - If the reopen finds the lock held, someone else took the run directory during the
    wait. The run ends with exit 4 `OWNER_BUSY`, as any other run would.
  - **The attempt is the probe.** Finished leaves replay with no provider call, and the
    deferred leaf is sent again on its own model and effort. Still limited, it fails and
    the run pauses again. There is no separate probe model or command.
  - Untested live: that a limited Codex request fails at once, and that limits are per
    model. Both rest on fixtures only.
- **Time:**
  - `timeoutMs` bounds working time across all attempts. Each attempt's deadline is now
    plus what is left of it, so the wait never uses it up.
  - A resumed attempt starts only with enough working time left (`attemptFloorMs`): at
    least 10 s, and at least a quarter of `timeoutMs`, plus what the provider takes off
    each leaf's deadline. On the CLI that margin is `graceMs` plus the provider's 500 ms
    settle margin. A library caller's provider is its own, so the margin is 0 there, and
    the 10 s absorbs the Codex default of 1 s.
  - Replay and store I/O also come first, so a shorter attempt could settle the
    deferred leaf as a terminal `TIMEOUT`. Below the floor the run ends
    `USAGE_LIMIT_PAUSED`, and a rerun starts with its full working time. So a run with
    `timeoutMs` under 10 s never waits.
  - The wait is bounded separately. It stops once another `everyMs` would take the total
    waited past `limitWait.maxMs`.
- **Stops:** the loop ends on any outcome other than `USAGE_LIMIT_PAUSED`, at the wait
  cap, below the working-time floor, or on an abort.
  - An abort during the wait (the library `signal`, or SIGINT/SIGTERM on the CLI) ends
    the sleep at once, leaving no timer or listener, and the run as `USAGE_LIMIT_PAUSED`,
    still resumable.
  - The host CLI also checks its parent once a second. A host whose parent is gone, for
    example a QA loop killed alone, which cannot forward a signal through `spawnSync`,
    ends its wait the same way and starts no further attempt. Otherwise it would wake
    later and send the old QA's fixes into a tree a newer QA owns: the wait holds no
    lock, so the newer QA's `fresh` check sees nothing held. An attempt in progress is
    not aborted; it holds the lock.
  - An abort during an attempt keeps today's code (for example `RUNTIME_ABORTED`).
  - A runtime or store that fails to close after a paused attempt ends the run with
    exit 3 and the close's code (`CLEANUP_UNCONFIRMED` for the runtime), as a failed
    close after a success already did. Untested: no test makes a close fail.
- **`limitWait`:** an optional `{everyMs, maxMs}`, in both the library options and the
  CLI args file.
  - `everyMs` is a safe integer from 1 to 86400000 (default 1800000, 30 minutes).
  - `maxMs` is a safe integer from 0 to 604800000 (default 93600000, 26 hours, which is
    autobuild's `maxLimitWaitHours`). `maxMs: 0` means no wait: Part 1's behaviour.
  - Any other shape, or another key, is `INVALID_HOST_INPUT`.
- **Visibility:**
  - The host prints nothing while it waits; CP-02e keeps its output to one line. Each
    SKILL.md says the command can block silently for up to 26 hours, and that SIGTERM or
    Ctrl-C stops it cleanly, resumable as in Part 1. Its `timeoutMs` line says the wait is
    not counted.
  - `graph-reconcile list --run-dir <dir>` shows the deferred call at any time, since
    inspect takes no lock.
- **Callers:** none passes `limitWait`, so all four CLIs get the defaults.
  - `/dev`, the QA loop and the host CLI run the host with no child timeout of their
    own.
  - `/blueprint` and `/release-pr` call the library in-process.
- **Declared:**
  - **/build-app** still kills its final-QA child, wait included, after twice its session
    timeout plus 5 minutes (12 h 5 min by default; amended 2026-12-30, it was the session
    timeout itself, which left the loop's one more host run no time). A session timeout over 24 h
    counts as 24 h there, the most a host takes, but the limit is never below it. It then brakes, and `/build-app resume` starts the final QA
    over: since D134 the driver always passes `fresh`, so no earlier QA invocation is
    resumed on the rebuilt tree.
  - **`land`:** a usage-limited merger waits, then the re-sent merger is refused by the
    merge marker (`MERGE_ALREADY_ATTEMPTED`) and the stage escalates. A person checks the
    PR, as for any land failure.
  - **Prompts:** no graph prompt holds a date (checked: no `SafeDate`, `Date.now` or
    `new Date` in the four graphs), so an attempt after midnight replays without
    `CONFLICT`.
- **Tests:**
  - Part 1's host and graph-reconcile cases pass `limitWait: {everyMs: 1, maxMs: 0}` so
    they keep exercising the pause without the default wait.
  - Risk, declared: the gate runs `node --test` with no test timeout. A future test that
    pauses on the file store without `limitWait` would wait 30 minutes and stall its CI
    shard, so such a test must pass `limitWait`.

## Acceptance (`acceptance/codex-parity/g4-limit-pause.test.mjs`, and one case in `tests/qa-loop.test.mjs`)

1. **Store:**
   - a `USAGE_LIMIT` settle writes `deferred` and answers the pause;
   - a repeated equal settle answers it again, and a different one is `CONFLICT`;
   - reserve with the same binding re-dispatches and rewrites the row `prepared`, and
     a different binding is `CONFLICT`;
   - `uncertain` leaves it alone;
   - inspect lists it with its code, and `failHeldCheckpoint` is `NOT_HELD`;
   - `AUTH`, `BILLING` and the other codes still settle `failed` and answer
     `undefined`;
   - hand-written `deferred` rows with another code or outcome are `CORRUPT`.
2. **Runtime on the file store:**
   - a usage-limited leaf pauses the run with `['paused_usage_limit']`, after the
     leaves before it returned;
   - a rerun of the same invocation calls the provider for no leaf that already
     returned, starts with the deferred leaf, then finishes the graph.
   - the runtime accepts `paused_usage_limit` in a sorted set with other blockers and
     refuses an unsorted one.
3. **Parallel leaves (cap 2):** the leaf already running settles, queued leaves never
   start, and the rerun sends only what did not return.
4. **graph-reconcile:** `list` shows the deferred call with its code; `fail` exits 2
   `NOT_HELD` and leaves the row unchanged.
5. **Host:**
   - exit 3 `USAGE_LIMIT_PAUSED` and no `result.json`;
   - the same invocation again exits 0 with `result.json`, without calling the
     provider for a leaf that already returned;
   - an `AUTH` leaf still exits 0 with an escalated result and a `failed` row
     (unchanged).
6. **QA loop** (`tests/qa-loop.test.mjs`): exit 3 `USAGE_LIMIT_PAUSED` with a run
   directory removes the in-flight file, and the next run mints a new invocation.
7. **/build-app** (`graphs/build/tests/driver-codex.test.mjs`): the QA loop's exit 3
   `USAGE_LIMIT_PAUSED` brakes the driver with the code in its message and "run /build-app
   resume to retry it".
8. **Part 2** (`acceptance/codex-parity/g4-limit-wait.test.mjs`, 14 cases):
   - the defaults and the floor;
   - the default wait applies when `limitWait` is omitted;
   - a limit that clears after two attempts finishes on the same invocation, with the
     checker replayed;
   - the wait cap, and `maxMs: 0`;
   - no lock and nothing held during a wait;
   - another process taking the run directory during a wait ends exit 4 `OWNER_BUSY`;
   - an abort during a wait ends it at once, leaves no timer or listener, and stays
     resumable;
   - an abort during a later attempt keeps the runtime's code;
   - a later attempt's deadline excludes the waits but not earlier work;
   - below the floor the run stops paused, including a CLI `graceMs` large enough that the
     margin decides it (bug hunt F1);
   - `limitWait` is validated in the library and the CLI;
   - **CLI with a fake `codex` that always reports a usage limit:** `limitWait` is
     honoured end to end, and a host whose parent is killed during its wait exits and
     never sends the leaf again.
