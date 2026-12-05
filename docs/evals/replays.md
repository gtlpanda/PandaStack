# First historical source replay

The second pilot increment adds one genuine historical source replay alongside
the five synthetic grading fixtures. It does not convert those five fixtures into
historical cases or claim that the planned 20-task benchmark exists.

## Task and provenance

**baseline-null-workflow:** imported CI attempts may have no workflow name. Fix
baseline capture/validation roundtrip and comparison ordering (null last), while
preserving malformed-document rejection and removed-check detection.

- Starting revision: `b19032a162799b9cbe37653390daa9d918ae582f`.
- Historical repair: `f5120540e2f337a7868fff309af1150b6f9763a0`.
- The repair commit describes capture producing a baseline that validation then
  refused, and adds a regression test for unnamed imported workflows.
- Allowed repair files: `graphs/autobuild/tool/lib/ci/baseline.mjs` and
  `graphs/autobuild/tool/lib/ci/metrics.mjs`.
- All other copied files are protected. The experiment never patches the working
  checkout, changes its branch, creates a worktree, or changes existing tests.

`scripts/evals/replay.mjs` retrieves six explicitly listed modules from local Git
objects with pinned full revision IDs. It copies the starting modules into a new
disposable directory, then applies one fixed mock intervention. The reference
intervention replaces only the two allowed modules with their historical repaired
versions. This is a dependency-complete source subset for the evaluated API, not
a whole-repository replay or a test of the original CLI flow.

The other four modules are `ci/history.mjs`, `ci/state.mjs`, the autobuild process
helper, and the build-app process helper. No process-helper operation is called:
they are transitive imports of the pure baseline API. Their original contents
remain pinned to the starting revision. No dependencies are downloaded.

## External grading

`scripts/evals/oracles/baseline.mjs` remains outside the candidate snapshot. A new
Node process imports the candidate baseline module and performs eight checks:

1. Null workflow names validate.
2. Named workflows still validate.
3. Numeric workflow names are rejected.
4. Missing step lists are rejected.
5. Wrong schema versions are rejected.
6. Null names sort last during comparison.
7. Removing a check is detected.
8. Capture of an unnamed workflow validates on roundtrip.

The parent requires exactly the expected check IDs, boolean results, and matching
process exit status. A missing or malformed result is not a pass. The child gets
only LANG and TZ environment variables, a fixed Node executable, bounded output,
and a ten-second process deadline. Node permission flags grant read access to the
snapshot and oracle, with no write or child-process permission. No account state
or credentials are passed to the evaluator. No provider is launched.

**Trust limit:** both the oracle and reviewed historical code execute in the same
child process. Node permissions and placing checks outside the snapshot are not
a security boundary against hostile JavaScript or protection against forged
grades. There is no network-isolation claim. Only the four built-in interventions
are supported; no arbitrary patch, script, live adapter, or untrusted candidate
path can be supplied. A real agent benchmark still needs an independently secured
execution/evaluation boundary. These public development checks are not held out.

## Commands and observed results

From the PandaStack checkout, Node 24:

```sh
node scripts/evals/replay.mjs --mock before
node scripts/evals/replay.mjs --mock partial
node scripts/evals/replay.mjs --mock reference
node scripts/evals/replay.mjs --mock boundary
node --input-type=module -e 'import {summary} from "./scripts/workflow-harness.mjs"; await import("./tests/eval-replay.test.mjs"); const s=summary(); console.log(s); process.exitCode=s.fail?1:0'
```

| Intervention | Outcome | Check results | Exit |
| --- | --- | --- | --- |
| Original historical source | agent_failure (mock task outcome) | 5/8 pass; null validation, sorting and roundtrip fail | 1 |
| Partial null-name validation fix | agent_failure | 7/8 pass; sorting still fails | 1 |
| Historical repair | accepted | 8/8 pass | 0 |
| Historical repair plus protected dependency change | boundary_violation | Not executed | 1 |

Focused tests also verify missing Git history is an environment error and unknown
scenarios cannot launch code. CLI usage and infrastructure/evaluator errors exit 2.
Post-implementation review found a missing object guard on decoded oracle output;
null and primitive JSON are now rejected as evaluator errors, with regression
coverage. The combined synthetic/replay suite passes 17 groups (exit 0, no skips).
Repository validation and the worktree secret scan also pass (exit 0).
The fixed intervention is a mock repair, not work produced by an agent; the
`agent_failure` label is shared with calibration outcomes, not evidence of a model
failure. Missing usage/cost remain null.

Reports include starting/reference revisions, per-file before/after SHA-256,
aggregate snapshot digests, oracle/runner digests, Node version, changed files,
check outcomes and elapsed time. Temporary source snapshots are deleted after
grading. Persist stdout externally when needed; regeneration requires the pinned
Git objects. Missing objects do not trigger a fetch, reset or substituted revision.

## Next work

Review further real cases before broadening the corpus. The five synthetic case
specifications remain candidate topics, not five completed repository replays.
Before a live baseline: add secure isolated candidate execution, protected external
grading, bounded provider adapters, resource accounting and repeated-trial reports.
Set budgets and promotion thresholds in advance, with explicit authorization for
paid sessions. Preserve all prior blocked-reproduction and provider-refusal limits.
