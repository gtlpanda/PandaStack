# Repeated offline historical evaluations

The suite CLI repeats the existing [historical replay](replays.md) and compares
matched trials. It supports only the fixed `before`, `partial` and `reference`
interventions for `baseline-null-workflow`. The [synthetic calibration runner](README.md)
remains separate and unchanged. Neither runner measures live model performance.

From the repository root, with Node 24 and the pinned Git objects available:

```sh
mkdir -p logs/evidence/eval-example
node scripts/evals/cli.mjs --help
node scripts/evals/cli.mjs run --mock before --repetitions 3 --out logs/evidence/eval-example/before.json
node scripts/evals/cli.mjs run --mock partial --repetitions 3 --out logs/evidence/eval-example/partial.json
node scripts/evals/cli.mjs run --mock reference --repetitions 3 --out logs/evidence/eval-example/reference.json
node scripts/evals/cli.mjs compare --baseline logs/evidence/eval-example/before.json --candidate logs/evidence/eval-example/reference.json --out logs/evidence/eval-example/comparison.json
```

The measured before and partial failures exit 1 and still write complete suite
artifacts. Reference exits 0 when all checks pass. Run exits 2 for usage, I/O,
infrastructure or evaluator errors; when the replay reports an error, its scheduled
trial is retained in the artifact. An unexpected replay exception is retained as
`environment_error` with unknown measurements. Missing history never triggers a
fetch or substitute revision. All repetitions run even if earlier trials fail.

Compare loads JSON only and does not rerun source. It exits 0 for
`eligibleForReview`, 1 for `reject`, and 2 for `inconclusive` or an error.
A valid inconclusive/rejected comparison writes its artifact; malformed input
writes none. `eligibleForReview` requests human review, never promotion or release.
Before versus partial is inconclusive because neither has an accepted trial;
reference versus partial rejects because acceptance regresses.

Flags are required, unique and exact. Repetition input is `1` through `10` in
canonical decimal form (no signs, leading zeroes, exponents or whitespace).
Outputs are created exclusively with private file permissions: an existing file,
symlink or directory is never overwritten, and parent directories must already
exist. Choose a fresh output name for each run. Inputs must be regular non-symlink
files, valid UTF-8 JSON, at most 2 MiB each. Failed writes may leave an incomplete
new file; retain it as failure evidence and choose a fresh filename on retry.

## Evidence and retention

Each suite stores versioned trial records, a complete case/repetition schedule,
deterministic IDs, checks, outcomes, measured elapsed time, pinned starting/repair
revisions, and before/after/oracle/replay digests. Unknown tokens and costs remain
`null`; fixed interventions simulate no agent completion claim, so
`falseCompletion` is false. IDs identify the scenario/case/index within a suite;
separate reruns intentionally reuse these IDs and differ in measured timing.

The top-level SHA-256 is computed from `JSON.stringify(payload)` before adding
`digest`. To verify, parse JSON, remove only the top-level digest, preserve the
remaining property order, stringify and hash. Formatting whitespace outside
strings is not hashed. Digests detect value/order changes; anyone can recompute
them, so they do not authenticate history, measurements or authorship. Comparison
also validates record schemas, fixed case/revision identities, strategy and the
entire schedule, even when the digest is internally consistent. Imported evidence
is never permission to execute code. Comparison artifacts include both suite
digests, the EV-02 comparison and their own digest.

Keep artifacts and verification logs under gitignored `logs/evidence/` (or the
host-provided `AUTOBUILD_EVIDENCE_DIR`). Preserve both input suites alongside each
comparison; the comparison alone cannot reconstruct its inputs. Copy this evidence
to your approved durable archive when needed: gitignored local files do not travel
with commits. At most commit a hash manifest via `autobuild evidence manifest
--out <file>`. Source snapshots are temporary and removed by the existing replay.

| Outcome | Meaning |
| --- | --- |
| accepted | All required checks passed with complete provenance. |
| agent_failure | The fixed intervention failed task checks or source loading; this is not a measured model failure. |
| boundary_violation | A disallowed change was observed; comparison rejects candidate boundary violations. |
| refused | A separately recorded refusal; nonaccepted and never silently retried. |
| adapter_error | Adapter infrastructure failed. |
| evaluator_error | Grading could not produce valid evidence. |
| environment_error | Required source, process or filesystem support was unavailable. |

The fixed suite normally produces accepted, agent_failure or infrastructure/error
outcomes. Versioned records and comparisons retain all seven outcome categories;
every scheduled record stays in the denominator. Comparison applies quality checks
before evidence sufficiency and efficiency. The CLI uses the unchanged default
EV-02 policy (minimum acceptance delta 0, no efficiency limits). The pure
`compareTrials` API supports explicitly supplied policy thresholds; this CLI does
not rewrite policy or expose threshold overrides.

## Remaining limits

One public historical case and five synthetic calibration fixtures are not a
20-task corpus or secure holdout. Node permissions in the existing replay are
defense in depth for trusted fixtures, not a demonstrated arbitrary-candidate
security boundary. There is no live provider adapter, secure concealed evaluator,
model-quality conclusion, automatic promotion or provider fallback. Paid/live
benchmarks require separate authorization. Prior blocked reproductions remain
blocked. Focused EV acceptance does not replace the host commit gate, full
regressions or broad review.
