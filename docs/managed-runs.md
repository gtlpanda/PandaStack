# Managed runs: doctor, run records and decision waiting

These are the Phase 1 and Phase 2 pieces of the [roadmap](../ROADMAP.md). They
serve autobuild and `/build-app` runs that PandaStack launches itself.

## Configuration doctor

```sh
node scripts/pandastack.mjs doctor --repo "/absolute/project path" --backend codex --json
```

**Usage.**
- **Backend:** `--backend codex` or `--backend claude`.
- **Output:** omit `--json` for human output.
- **Model:** `--model MODEL` applies the same main-model override as managed
  autobuild launches.

**What it does.** Doctor reads central and project configuration and checks the
generated agent files without updating them. It reports the effective settings,
with their sources.
- **What it never does:** inspect credentials or make model calls.
- **Exit codes:** 0 for ready, 2 for degraded or blocked, and 1 for an invalid
  invocation or an unexpected failure.

**What default inspection checks.** Default inspection checks that the
executables are available, using the managed binary and PATH selection. It
executes no provider code, not even `--version`.
- **What it reports as unknown:** the runtime version is null, and the model,
  effort and concurrency controls are unknown, with explicit evidence that
  nothing was executed.
- **Readiness:** a missing executable is blocked. Otherwise a valid configuration
  is degraded until a trusted capability probe supplies evidence. The CLI passes
  no probe, so from the command line the best result is degraded (exit 2); only a
  library caller with a probe can reach ready.
- **Earlier version outputs:** live version outputs in earlier records describe
  prior behaviour; default inspection now deliberately leaves the version unknown.
- **The library's injected probe** is a trusted integration and testing boundary,
  not evidence read from project files. For bare executable names it also supplies
  discovery evidence. Explicit binary paths are checked locally, even with
  injection.
- **Scope:** these reports describe the managed launch configuration, not
  interactive sessions or account-level model access.

**The `codex-cli` check (Codex backend).** It appears when a Codex install is
found, and it is informational: it names the Codex that the launch will use and
any other `codex` on PATH. Versions are read from package files (npm's
`package.json`, or a standalone install's `codex-package.json`), not by running the
binaries. It always passes, so readiness does not depend on what else is
installed. `autobuild` preflight is what refuses
an older Codex that shadows a newer one.

## Local run lifecycle records

Autobuild roots, managed Claude and Codex builder and review sessions, build-app
roots, and managed Claude sessions write immutable metadata through
`core/skills/run-records/tracking.mjs`.
- **Parent ids:** session parent ids use async-scoped context.
- **Run ids:** each invocation gets a fresh id.
- **What records nothing:**
  - the native `/dev`, `/blueprint`, `/release-pr`, QA-loop and security-audit
    runners;
  - native hunt graph leaves;
  - availability probes.

  Only autobuild and the `/build-app` driver write records.
- **Authority:** existing runner logs and ledgers remain authoritative.

**Where records go.** The default store is Git's per-worktree `pandastack-runs`
path.
- **A shared store:** set `PANDASTACK_RUNS_DIR` to an absolute directory for a
  shared local store. Library callers can override it with `storeDir`.
- **Reading them:** use `createRunStore(directory).listRuns()` and `readEvents(id)`
  from `core/skills/run-records/store.mjs`.

**Placement rules.**
- **Refused:** managed tracking rejects a store inside the project or the runner's
  working tree, ignored directories included, before creating any path. So is a store
  whose own `runs` or `events` folder is the project or the runner. A rejected
  placement emits the usual tracking warning, and the work runs unrecorded.
- **Another spelling of the path:** folders are compared by device and inode as well as
  by path, so another letter case, or a second mount of the project folder, is refused
  too. A second mount of only a subfolder of the project is not recognised.
- **Allowed:** the exact Git metadata `pandastack-runs` namespace and its
  descendants, including in linked worktrees.
- **Unknown folder:** if the device or inode of a folder cannot be read, the store is
  refused and the warning says `cannot identify the store folder`.
- **Outside Git:** the supplied canonical directories are protected.
- **Recommended:** choose an external shared store.
- **The direct API:** `createRunStore` has no placement restriction.

**Platform and durability.**
- **Where it works:** run records work on macOS, Linux and WSL. Linux and WSL use
  `/proc/self/fd` directory anchors; macOS runs each operation in a short child
  process that checks every directory it enters. Both fail closed if a check fails.
- **What is weaker on macOS:**
  - **Moved folders:** Linux holds each folder open and keeps using it even if another
    process moves it. macOS enters a folder by name and then checks that it is the same
    one. If it was swapped in between, the record is refused, not written elsewhere.
  - **Letter case:** most macOS volumes treat `Run-1` and `run-1` as one name. The store
    refuses a run or event id whose file is stored in another letter case.
  - **Speed:** every operation starts a Node process, so it costs more than on Linux.
- **Linked folders:** a store path that goes through a symbolic link is refused on every
  system. On macOS `/tmp` and `/var` are such links: use `/private/tmp`, or a folder in
  your home directory.
- **Not on macOS yet:** the decision queue, and the security audit's journal and
  partial reports, need Linux or WSL.
- **Syncing:** writes synchronize the directory parents and the publication
  directory. An immutable replay retries the publication sync.
- **Other processes:** only the store may change its directory. If another process
  renames or moves part of it during a write, later reads may refuse the record.

**What is stored.** Only allowlisted settings, never prompts, commands, output or
credentials.
- **Provenance:** effective merged adapter settings use runtime provenance where
  the original provenance is unavailable.
- **Build-app's model:** build-app records the model it selected, including
  `HARNESS_BUILD_MODEL`.

**Failures.**
- **Storage failures** emit a bounded warning and leave execution outcomes as they
  were.
- **Exceptions** are rethrown unchanged.
- **Interruptions:** an interruption or a crash can leave a started record with no
  terminal event.
- **Run-id conflicts:** a conflicting supplied run id does not modify the earlier
  run.

**Tests and evidence.** Focused tests under `tests/run-tracking.test.mjs` are
discovered by normal workflow CI. Coverage with fake providers establishes neither
native provider support nor live readiness; supervisor-run acceptance and live
dogfood evidence remain required.

## Opt-in review burden journal

Replace the script path below with its absolute path and run the
example from the worktree you want to record. Use lowercase UUIDv4 values for
actions, tasks, and attempts. Give each new event a fresh action ID and save it
for retries. Retrying the same ID and normalized operands returns the original
sequence and time. Reusing the ID with different operands returns `CONFLICT`.

```sh
rb() { node /absolute/path/to/PandaStack/scripts/review-burden.mjs "$@"; }
uuid() { node -e 'console.log(require("node:crypto").randomUUID())'; }
t=$(uuid)
a=$(uuid)
rb register "$(uuid)" "$t" "$a" bughunt codex
rb start "$(uuid)" "$t" "$a"
# Perform the active part of the review.
stop_action=$(uuid)
rb stop "$stop_action" "$t" "$a"
rb correct "$(uuid)" "$t" "$a" tests
rb close "$(uuid)" "$t" "$a" 1
```

Workflows are `dev`, `bughunt`, `autobuild`, `build-app`, and `session`.
Backends are `claude` and `codex`. Correction reasons are `behavior`, `tests`,
`scope`, `docs`, and `other`. Close with the attempt's exact correction count.
Counts are nonnegative safe integers. Leading zeros normalize on replay.
An interrupted timer stays open. Stop it with the same task and attempt IDs
before starting another timer. If a stop may have succeeded, retry its action ID.

The first write creates `pandastack-review` (0700) in that worktree's absolute
Git directory. The journal and its event files (0600) belong to the caller.
Use a trusted local POSIX filesystem with hard links. Power-loss durability has
not been verified.
Entries are local reviewer attestations. Identity and evidence authentication
and authority over verification gates are outside the journal's scope.

### Read the review journal

From the recorded worktree, run
`node /absolute/path/to/PandaStack/scripts/review-burden-report.mjs`.
Both tools check absolute `PATH` entries in order and skip relative or empty entries.
They run the first literal entry plus `/git` whose target resolves to an executable
regular file outside the checkout. The tools stop with `GIT_UNAVAILABLE` if there
is none. Anyone who can replace a file in an outside PATH directory between the
check and the launch already controls the user's `PATH` and is outside this threat
model. A failed write to stdout is `IO_ERROR`, status 1.
The command prints local JSON and leaves the journal untouched. An unrecorded
worktree reports `journalPresent: false`.

The report counts observed corrections even on open attempts. Active time comes
from completed start/stop intervals. Time before, between, and after those
intervals is excluded. Each task contributes one sample, summed across its
attempts, when every attempt has a complete timer and close. Attempts list any
missing timer, stop or close. The median includes the timed task count and is
`null` when there are no complete samples.

### Include local run evidence

Pass `--runs` and pipe a local JSON file into the command.

```sh
node /absolute/path/to/PandaStack/scripts/review-burden-report.mjs --runs < run-evidence.json
```

The file contains an `attempts` array. Each row requires `taskId`, `attemptId`
and `runId`. Use the exact journal IDs for a match. Each row may also include
`outcome` (a short identifier such as `finished` or `failed`), `durationMs`,
`costUsd`, `independentlyVerified` (boolean) and `plannedApprovals`
(nonnegative integer). Omitted and null facts are reported as missing. Repeated
JSON keys within an object cause `INVALID_INPUT`, with no report emitted. Duplicate
rows for the same task and attempt must agree. The report includes attempts
with missing journal events or missing run evidence. The summaries count
absent journals, missing timer starts and stops, and missing review closes
individually alongside the missing run fields.

The output provides per-run summaries and one summary across the input. For
each scope, outcome counts and observed approvals are reported separately
from corrections. The duration total requires duration evidence for every
attempt. Spend includes failed attempts and retries. Cost per completion
requires known spend and verification status for every attempt, plus at least
one independently verified task. Observed spend is available when only some
attempts have cost evidence. A task counts once as a verified completion in
each summary, even if it has multiple independently verified attempts. The
input supplies verification status explicitly. Closing a journal attempt
records the review and its correction count.

## Opt-in managed decision waiting

Autobuild can wait for explicitly assigned ordinary questions immediately before
one named feature's builder. Configure `decisions` as described in the
[autobuild decision gate guide](../graphs/autobuild/tool/README.md#managed-decision-gate).

**How it waits.**
- **No model while waiting:** it waits without a model process.
- **Before launch:** it acknowledges the matching queue receipt.
- **What the builder sees:** only delimited, untrusted question and
  selected-answer data.
- **Approvals:** approval requests need a manual handoff and never release this
  gate.

**Setup.**
- **The queue:** use a private, external Linux or WSL local directory for the
  shared SQLite queue.
- **`decisions.runId`:** a stable logical retry group, separate from the fresh
  Phase 1 invocation and session ids.

**What it reports.** Version 2 `PANDASTACK_DECISION` lines correlate waiting,
received and failed waits, without answer text or actor data.
- **Limits:** these observations do not yet establish complete trace coverage or
  that a model consumed the answer.
- **Failures:** a queue failure stops the builder, and an observation failure
  leaves queue and work behaviour unchanged.

**Not covered.**
- **Active sessions:** this gate does not deliver to an active native session.
- **Interactive adapters:** unsupported ones, Claude included, need an explicit
  manual handoff.
- **Session resume:** terminal session resume is a separate capability.
- **Fallback:** there is no provider fallback.

### The Codex delivery adapter

The [Codex delivery adapter](../core/skills/decisions/codex-delivery.mjs) takes a
caller-owned, connected app-server transport and exact thread and active-turn ids.

**How it delivers.**
1. It reserves an ordinary question's dispatch durably, before `turn/steer`.
2. It sends only delimited, untrusted question and selected-answer data.
3. It commits the validated turn receipt with the queue acknowledgment.

**Replays and limits.**
- **Replays:** an identical acknowledged delivery and target replay sends nothing.
- **Discovery:** it never discovers or attaches to arbitrary sessions.

**When it stops.** An interrupted or uncertain dispatch, a mismatched receipt or a
changed target needs `MANUAL_HANDOFF`.
- **No automatic recovery:** there is no automatic resend or reset API. Reconcile
  against the owned session before choosing further work.
- **Inflight reservations:** an ordinary queue ack cannot clear an inflight native
  reservation.

**What it is not.** It is not an exactly-once remote-effects guarantee, not proof
that a model consumed the answer, and not permission to merge, publish or deploy.
- **Claude:** interactive delivery remains unsupported.
- **Testing:** adapter tests use synthetic owned transports. The supervisor owns
  the final ephemeral-session live smoke test and the full gates.
- **Receipts:** native receipts are separate from managed-launch trace receipts.

**Observation output.** Output failures leave decision results unchanged.
- **Failed closing emissions:** they return and replay an incomplete snapshot,
  without emitting again.
- **The default stdout sink** handles asynchronous write errors. A snapshot
  returned earlier does not prove a later write succeeded.
- **On ordinary completion:** the owning autobuild CLI waits up to one second for
  pending observation writes, which lets temporary backpressure clear.
- **Broken output or the deadline:** pending traces are marked incomplete and the
  workflow exit code is kept, with no output replay.
- **Uncertain native dispatch:** the decision ack CLI keeps the safe
  `MANUAL_HANDOFF` code and leaves the acknowledgment unset.
