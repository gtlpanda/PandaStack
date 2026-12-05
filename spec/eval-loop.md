# Evaluation-loop delivery

Authorized by the user's request to work through the evaluation-loop plan using
autobuild on 2026-12-04. This is a new supervised batch, not a continuation of the
completed CI-optimizer feature list. Preserve all previous frozen requirements.

## Outcome

Deliver a usable offline workflow that runs bounded repeated trials, records
versioned evidence, compares baseline/candidate outcomes on matched cases, and
produces an explicit review decision. Build on scripts/evals/runner.mjs and
replay.mjs; retain their honest separation of synthetic calibration, fixed
historical source replay and live model performance. Node 24 ESM, no new packages.

The concrete signatures and executable acceptance are in spec/contracts/eval-loop.md
and acceptance/eval-loop/. New implementations live in scripts/evals/. New focused
implementation tests use the existing scripts/workflow-harness.mjs conventions.
Do not change frozen acceptance to make implementation pass. Records and comparisons
must fail closed for invalid, incomplete, duplicated or incomparable evidence.

## Completion and evidence

Complete each frozen feature through the pinned external autobuild host. Verify
the resulting CLI end to end with repeated before/partial/reference runs and
reload the produced artifacts for paired comparison. Retain unknown costs/tokens;
no mock result is a model baseline. Preserve the full existing gate definitions;
full regression/review results are separate from focused feature completion.
Report any blocked/unrun required checks explicitly. No automatic promotion,
push, merge, release or policy rewrite.

## Remaining original-plan requirements

The five public synthetic fixtures and one historical replay do not constitute
the planned 20-task corpus or a protected holdout. Additional real historical
cases must each have before/repair provenance and negative controls. A secure
arbitrary-candidate runner requires a demonstrated access boundary separating
candidate execution from grading. Bubblewrap's basic capability check succeeded
under normal supervisor escalation; it does not prove the full boundary.

After the offline pipeline is delivered, the supervisor must assess those remaining
requirements and continue useful authorized work. Do not silently relabel a
development fixture held out or fabricate twenty historical tasks. Live benchmark
spending and a model-quality conclusion require separately bounded experiments;
this batch's implementation model sessions are not benchmark trials.

## Limits

Use the existing isolated checkout on branch work. Do not launch providers from
builder tests, use fallback providers, or retry/translate any historical blocked
reproduction. No changes to verify.sh, SKILL.md files, offering catalog or existing
acceptance tests. Preserve any unknown user changes. Builder sessions leave Git
and completion flags to the host, append feature evidence to PROGRESS-eval-loop.md,
and report blockers with their exact failing operation.
