# Offline evaluation loop autobuild contract

This batch completes a bounded **trusted historical-mock** experiment workflow.
It does not run arbitrary candidate code, providers, model benchmarks or concealed
held-out tests. Reuse the existing fixed `scripts/evals/replay.mjs` interventions.
The registry remains its one honest historical case; do not claim twenty cases,
secure sandboxing, live quality gains, or automatic promotion.

## EV-01: versioned trial records

Add `scripts/evals/records.mjs` exports `validateTrial(record) -> string[]` and
`createTrial(record) -> detached JSON copy`. Validation returns errors, never
throws for ordinary malformed JSON values. Creation throws an Error with
`code: INVALID_TRIAL` on invalid input. Never mutate inputs or persist extras.

Required fields, and no others:

- `schemaVersion: 1`, `mode: historical-mock-replay`.
- `trialId`, `caseId`, `strategy`: nonempty strings matching
  `[A-Za-z0-9][A-Za-z0-9_-]{0,127}`.
- `trialIndex`: safe integer 1..10.
- `outcome`: accepted, agent_failure, boundary_violation, refused, adapter_error,
  evaluator_error, or environment_error.
- `accepted`: boolean exactly equivalent to outcome accepted.
- `falseCompletion`: boolean; accepted implies false.
- `checks`: dense array of unique `{id,passed}` entries, no extra keys; ID grammar
  as above and passed boolean. Accepted requires at least one check and all pass.
- `durationMs`, `costUsd`: null or finite nonnegative numbers.
- `tokens`: null or nonnegative safe integer.
- `provenance`: exact fields `startingRevision`, `referenceRevision` (null or
  lowercase 40-hex), and `beforeDigest`, `afterDigest`, `oracleDigest`,
  `runnerDigest` (null or lowercase 64-hex). Accepted requires every field present
  and non-null. Nonaccepted outcomes may lack measured evidence via nulls.

Reject sparse arrays, duplicate check IDs, unknown keys, NaN/Infinity and malformed
types. `createTrial` detaches all nested data; null usage is never rewritten to 0.

## EV-02: paired comparison

Add `scripts/evals/compare.mjs`, export
`compareTrials({baseline, candidate, policy = {}}) -> comparison`.
Both inputs must be nonempty dense arrays of valid EV-01 records, with unique
trialId and unique `(caseId,trialIndex)` in each arm. Pair by that tuple, not array
order or strategy. Pair sets must be equal. Each arm uses one strategy.
Nonnull `startingRevision`, `beforeDigest` and `oracleDigest` must match within
each pair; mismatches reject. Missing evidence remains inconclusive. Different
runnerDigest or afterDigest is allowed. Invalid inputs throw code
`INVALID_COMPARISON`. Reuse EV-01 validation; perform no commands or external actions.

Policy allows only `minAcceptanceDelta` (default 0, finite -1..1),
`maxDurationRatio` and `maxCostRatio` (default null, otherwise finite >0).
Return `schemaVersion:1`, `mode:historical-mock-replay`, normalized `policy`,
`total`, `wins`, `losses`, `ties`, `baseline` and `candidate` summary objects,
`metrics:{durationRatio,costRatio}`, `decision`, and `reasons` (string array).
Each arm summary includes `accepted`, `acceptanceRate`, and `outcomes` counts for
all seven outcomes, plus `durationMs`, `tokens`, `costUsd`. Aggregate metrics are
null if any trial in that arm has unknown value; otherwise sum the values.
Every scheduled record remains in denominators. Win/loss means candidate accepted
and baseline not, or vice versa; all other pairs tie. Order cannot change result.

Decision precedence: reject if candidate has any boundary violation, false
completion, any paired acceptance loss, or candidate acceptance rate minus
baseline rate is below minAcceptanceDelta. Otherwise inconclusive if either arm
has adapter/environment/evaluator errors, missing pairing provenance, or candidate
has no accepted trial. Otherwise check requested efficiency thresholds: any known
ratio above its limit rejects; a required ratio that is unknown makes the result
inconclusive. A ratio is null unless both sums are known and baseline >0.
Otherwise decision is `eligibleForReview`. It never means automatic promotion.
Refusals remain separately counted and nonaccepted, never silently retried.

## EV-03: suite execution and CLI artifacts

Add `scripts/evals/suite.mjs`, export `runSuite({scenario,repetitions})`.
Only before/reference/partial scenarios; repetitions safe integer 1..10. Invalid
inputs throw code `INVALID_SUITE`. Run existing historical replay once per trial,
mapping evidence into EV-01 records. Fresh trial indices and IDs are unique and
deterministic. Keep failures in the report. No provider or arbitrary adapter path.
Return suite artifact with `schemaVersion:1`, `kind:eval-suite`,
`mode:historical-mock-replay`, `scenario`, `repetitions`, `caseIds` (the one actual
case ID), `trials`, and `digest`. Trial strategy equals scenario. Trial count equals
caseIds.length * repetitions; identities and provenance agree with replay output.
`falseCompletion` is false for fixed interventions (no agent claim is simulated).

Artifact digest is lowercase SHA-256 of `JSON.stringify(payload)`, where payload
is the complete artifact without its top-level digest, retaining JSON property
order. Compute it before adding digest. This pins bytes/values, not authenticity.
Reject inconsistent or incomplete suite artifacts before comparison, including
wrong digest, duplicate IDs, mismatched scenario/strategy, wrong case/repetition
counts, or invalid records. Importing JSON is never permission to execute code.

Add `scripts/evals/cli.mjs`:

```
node scripts/evals/cli.mjs run --mock before|reference|partial --repetitions N --out FILE
node scripts/evals/cli.mjs compare --baseline FILE --candidate FILE --out FILE
node scripts/evals/cli.mjs --help
```

Strict unique flags; unknown/missing flags, repeated flags and extra arguments
are usage errors. Repetition input must be decimal integer 1..10. Output paths
are user-selected files, created exclusively: never overwrite existing regular
files, symlinks or directories; no auto-created parent directories. Use no shell
interpolation. JSON inputs are regular non-symlink files, maximum 2 MiB each;
reject malformed, unsupported or digest-invalid artifacts without writing output.

Run writes the complete suite artifact even for measured failures. Exit 0 if every
trial accepted, 1 for a completed suite with measured nonacceptance, 2 for usage,
I/O or any infrastructure/evaluator error. Compare writes an artifact containing
`schemaVersion:1`, `kind:eval-comparison`, `mode:historical-mock-replay`,
`baselineDigest`, `candidateDigest`, `comparison` (EV-02 output), and its digest.
Exit 0 for eligibleForReview, 1 for reject, 2 for inconclusive/error. Help exits 0.
Output may provide a short human status but never claim live model improvement.

Preserve existing prototype checks and historical replay results. Documentation
must include commands, artifact retention, digest limitations, outcome meanings,
and the secure/live capabilities still unavailable. No production policy rewrite,
historical blocked reproduction, provider fallback, or threshold weakening.
