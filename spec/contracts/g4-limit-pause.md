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

## Part 2 (next pull request, not built here)

`runGraphHost` waits and resumes on its own:
- After a `USAGE_LIMIT_PAUSED` attempt it keeps the store open (the run lock stays
  held), waits, then runs the same invocation again in a new runtime.
- It stops on any other outcome, at the wait cap, or on an abort.
- `timeoutMs` bounds working time across attempts; the wait is bounded separately, by
  default 30 minutes between attempts and 26 hours in all (autobuild's defaults).
- An abort during a wait ends the run as `USAGE_LIMIT_PAUSED`, still resumable.

**Open, for the owner:** whether each attempt is the probe (the deferred leaf itself,
on its own model), or whether a one-turn Codex probe runs first through
`waitUntilAvailable`.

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
