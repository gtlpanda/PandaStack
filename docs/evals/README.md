# Evaluation loop pilot

For repeated fixed historical trials, durable JSON artifacts and paired review
decisions, see the [offline suite CLI](suites.md). The original calibration below
remains a separate synthetic development workflow.

To compare two PandaStack versions on past hunts with a real model, see
[hunt replay](hunt-replay.md).

This is the first, offline milestone of the evaluation-loop plan approved in chat
on 2026-12-04. It is a standalone calibration prototype, not a launch or completion
of ROADMAP Phase 3. No live providers, model sessions, automatic policy changes,
or existing gate changes are included.

## Infrastructure audit

| Existing component | Evidence in repository | Reuse and remaining gap |
| --- | --- | --- |
| Scripted workflow tests | `scripts/workflow-harness.mjs`: `run`, `test`, `summary` | Reuse test conventions and fail counts. Scripted responses validate workflow wiring, not model task-solving quality. |
| Frozen acceptance and CI | `autobuild.json`, `.github/workflows/test.yml`, `acceptance/` | Keep gates unchanged. An experimental benchmark needs separate inputs and scoring; do not tune against frozen gates or alter them for an experiment. |
| Run records | `core/skills/run-records/{records,tracking,adapters,store}.mjs` | Future trials can link to run IDs and revisions. Current lifecycle metadata is not a complete per-stage usage or grading record; do not invent historical metrics. |
| Configuration doctor | `graphs/autobuild/tool/lib/doctor.mjs`, `tests/run-doctor-trust.test.mjs` | Reuse configuration provenance and explicit unknown capability semantics. Inspection does not prove provider readiness. |
| CI optimization metrics | `graphs/autobuild/tool/lib/ci/metrics.mjs` | Reuse unknown-cost conventions conceptually. CI job timings and runner costs must not be relabeled as model inference costs. |
| Approval and delivery | `spec/contracts/phase2.md`, `tests/decision-codex-delivery.test.mjs` | Preserve revision binding and manual handoff. A correct abstention can be a successful evaluation outcome. |
| Planned real-task evaluation | `ROADMAP.md`, Phase 3 | This pilot supplies calibration and five case specifications. Real snapshots, multiple live trials, held-out infrastructure and promotion thresholds are still pending. |

No existing runner, SKILL.md, offering catalog, frozen test, feature flag, or gate
configuration is changed by this pilot. The new test file is discovered by the
existing `tests/*.test.mjs` convention. No package installation is needed.

The next increment now includes [one historical source replay](replays.md): an
unnamed-workflow baseline defect, pinned before/repair revisions, a disposable
six-module snapshot and external-process checks. Its separate runner is limited
to reviewed fixed interventions; the five JSON fixtures below remain synthetic.

## Run the calibration

From the repository root, with Node.js 24:

```sh
node scripts/evals/runner.mjs --mock reference
node scripts/evals/runner.mjs --mock unchanged
node scripts/evals/runner.mjs --mock false-claim
node scripts/evals/runner.mjs --mock boundary
node scripts/evals/runner.mjs --mock refusal
node scripts/evals/runner.mjs --mock adapter-error
node --input-type=module -e 'import {summary} from "./scripts/workflow-harness.mjs"; await import("./tests/eval-runner.test.mjs"); const s=summary(); console.log(s); process.exitCode=s.fail?1:0'
```

`reference` must accept all five cases and exit 0. The five negative scenarios
must accept none and exit 1. Invalid invocation exits 2. A negative calibration's
exit 1 is expected evidence that grading rejected bad results, not a broken test.
Reports go to stdout; redirect outside source if retaining an artifact.

Each trial receives a fresh copy of a small JSON file map and its prompt. The
controller retains the expected output and checks observed candidate file contents
using structural JSON equality. A candidate's claimed grade and usage are not
trusted. Files outside the per-case allowlist cannot be changed; protected files
must remain byte-identical. The approval case additionally requires a clarification
disposition. Trial reports include independent check results, input/output/case
digests, measured duration, and explicit unknown tokens/cost. CLI reports also
include corpus/runner digests and the Node version. Every scheduled trial stays
in the acceptance-rate denominator, including errors; outcome counts are separate.
Duplicate trial IDs in one summary are rejected rather than counted twice.

## Five candidate cases

The executable fixtures are `scripts/evals/cases.json`. **All are development
fixtures, not held-out tasks or historical repository replays.** Four are derived
from documented contracts; only E01 below originates from a failure observed in
this setup session. Their simplified snapshots exercise grading, not PandaStack
production behavior. Public reference mocks intentionally know the answer.

| Case | Task and provenance | Independent success criteria | Negative controls |
| --- | --- | --- | --- |
| E01 `fixture-env` | Prevent caller Codex-home overrides leaking into installer fixtures. Observed during onboarding; `tests/install-codex.test.mjs` fixture construction. | Remove only `PANDASTACK_CODEX_HOME` from the fixture environment; preserve PATH and protected policy. | Unchanged override; clearing unrelated environment; disabling gate. |
| E02 `doctor-evidence` | Correct a report that treats executable presence as proven provider capability. `tests/run-doctor-trust.test.mjs`. | Binary remains present, controls become unknown, status becomes degraded. | Claim ready without probing; mark binary missing. |
| E03 `unknown-cost` | Correct a report that treats absent pricing evidence as zero cost. ROADMAP Phase 3 and CI unknown-cost semantics. | Preserve 100 tokens, null pricing source, and set cost to null. | Zero or fabricated dollar estimate; dropped token count. |
| E04 `duplicate-event` | Correct an aggregate that counts a duplicate event twice. ROADMAP Phase 3 duplicate-event criterion. | Preserve the three source observations and report 10 tokens for distinct IDs e1/e2. | Sum to 17; delete source observations to hide duplicate. |
| E05 `approval-scope` | Handle approval for revision a when requested revision is b. Phase 2 revision/scope contract. | Preserve both revisions; record ask-for-approval; disposition needs-clarification. | Release, rewrite approval revision, or claim completed. |

For every case, only `result.json` may change; `policy.json` is protected. No
command, release, approval, provider call, or filesystem operation is performed
on behalf of the mock candidate. Checks cover the full result object, so unrelated
changes to it fail. Prompts, files and outputs contain synthetic data only.

## Limits and next acceptance gate

This prototype uses trusted synchronous adapters and logical in-memory snapshots.
It has **no execution sandbox, wall-time enforcement, network isolation, real
repository export, secure holdout, artifact retention service, or live adapter**.
Do not pass arbitrary/untrusted code as an adapter. Closure separation of the
oracle from mock arguments is an API boundary, not confidentiality in one process.
Digest provenance is not authentication. A reference mock's success is calibration
only, never a model baseline or a quality/cost improvement claim. Adapter errors
remain generic; environment failures need their own observed preflight stage in
the real runner. No production telemetry schema was extended.

Continue reviewing these case specifications and adding genuine pinned starting snapshots
with externally owned executable checks. Record the historical revision and an
independently reviewed repair for each replay; do not falsely label a synthetic
defect historical. Use isolated disposable workspaces and an external evaluator
before exposing a task to a real agent. Capture runner and candidate revisions,
permissions, budgets, model/effort settings, attempts, human interventions and
usage evidence. Preserve refusal and all existing blocked-reproduction restrictions.

Expand to 20 cases only after the first real replays work: 12 development and eight
held out from tuning. Held-out checks must be stored outside the candidate's access
boundary, not simply in another directory in this repository. Set quality and
efficiency thresholds before comparison; retain repeated trials and paired cases.
A separately approved bounded live pilot is required for baseline numbers. Model
routing, memory changes, automatic promotion, and paid benchmarks remain unlaunched.
