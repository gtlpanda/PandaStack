# HF-01: a hunt whose agents all failed must not pass

Frozen acceptance test: `acceptance/harness-fixes/hf-01-failed-hunt.test.mjs`.
Run it with `node --test acceptance/harness-fixes/hf-01-failed-hunt.test.mjs`.
Do not edit the test to make it pass.

## The defect

`graphs/hunt/workflows/bughunt-flow.js` ends every run that reaches the end
with `finish('done', ...)`. That holds even when no agent did any work:

- A failed impact mapper only logs a line.
- A failed hunter only adds coverage `not_covered` ("the hunter returned nothing").
- When the impact mapper fails and intake routed no lens, the run finishes
  `done` with empty coverage. The disposition is then `pass`.

`/bughunt` saves a `done` run as a finished hunt. `review-status.mjs` then
reports `hunted: true`, and `gate.mjs` lets `gh pr create` through
(`graphs/hunt/skills/bughunt/gate.mjs:145-147` accepts `docsOnly || hunted`).
A real run hit this when the agent types were not installed. Its history held
`{"node":"impact","label":"impact map","error":"agent({agentType}): agent type 'impact-mapper' not found. Available agents: ..."}`
and one such `hunt` entry per lens.

## Required behavior

All decisions are structural. They read `hunts` (the hunt results) and
`ledger.history`. They never parse a reason string. They never read
`lastNodeError`, which parallel hunters overwrite.

Terms:

- A hunter **failed** when its entry in `hunts` is null (falsy). `runNode`
  returns null when `agent()` throws or returns null.
- The **lenses** are `ledger.routing.lenses`: the lenses dispatched, after the
  hunter cap, in routing order. `L` below is that list joined with `", "`.
- The **first recorded hunt error** is the `error` of the first entry in
  `ledger.history` with `node === 'hunt'` and a string `error`.
- The **impact error** is the `error` of the first entry in `ledger.history`
  with `node === 'impact'` and a string `error`.
- The **install hint** `H` is appended right after a quoted error message when
  that message contains the substring `not found`. Otherwise `H` is empty.
  Nothing else depends on the text `not found`.

### E1: every hunter failed

Condition: at least one lens was dispatched, and every entry in `hunts` is null.

- Check it right after the hunt results are collected, before merge. It applies
  in every mode (`discover`, `propose`, `fix`).
- End with `finish('escalate', reason)` and return.
- No skeptic, referee (`advisor`), reproducer, runner, repairer, or fix-verifier
  runs after that. A contested earlier finding is not refereed.
- If a hunt error was recorded, the reason is exactly
  `hunter failed for every lens (L): <first recorded hunt error>H`.
  This form applies whenever any hunt error exists, even if other hunters
  returned null without an error.
- If no hunt error was recorded, the reason is exactly
  `hunter returned no result for every lens (L)`.
- E1 quotes the hunt error, not the impact error, even when both failed.
- One dispatched lens whose hunter failed counts as "every lens".

### E2: impact failed and nothing was routed

Condition: the impact mapper returned null (it threw or returned null), and no
lens was dispatched.

- Check it where the code now finishes `done` with
  `the change has no code or tests for any lens to hunt in`, before that finish.
- End with `finish('escalate', reason)` and return.
- If an impact error was recorded, the reason is exactly
  `impact-mapper failed: <impact error>H; intake routed no lens, so nothing was hunted`.
- If no impact error was recorded, the reason is exactly
  `impact-mapper returned no result; intake routed no lens, so nothing was hunted`.

### What an E1 or E2 result carries

- `status` is `'escalate'`.
- `findings` is the `prior` list, untouched: not re-merged, restamped, or
  marked stale. (The existing no-lens path calls `mergeFindings`; E2 must not.)
- `added` is `[]`.
- `findings`, `added`, `merged`, `dropped`, `coverage`, and `history` stay
  arrays (`graphs/hunt/skills/bughunt/native-status.mjs:358-360` requires it).
  `routing` and `impact` keys stay present.

### Exact strings

| Name | Text |
|---|---|
| install hint `H` | ` (run install.sh; the agent types load in a new session)` (leading space) |
| E1, error recorded | `hunter failed for every lens (L): <msg>H` |
| E1, no error | `hunter returned no result for every lens (L)` |
| E2, error recorded | `impact-mapper failed: <msg>H; intake routed no lens, so nothing was hunted` |
| E2, no error | `impact-mapper returned no result; intake routed no lens, so nothing was hunted` |

`hunter` and `impact-mapper` are `NODES.hunt.agentType` and
`NODES.impact.agentType`. Using those values or the literals gives the same text.

Example (the production failure, three lenses):
`hunter failed for every lens (logic, regression, security): agent({agentType}): agent type 'hunter' not found. Available agents: claude, Explore, general-purpose, Plan (run install.sh; the agent types load in a new session)`

### Unchanged behavior (regression guards in the test)

- Impact failed, hunters ran and returned: `done`. The log line
  `impact-mapper failed: boom; routing on the intake signals alone` stays.
  `graphs/hunt/tests/bughunt-flow.test.mjs:179-186` asserts it.
- Some hunters failed, at least one returned: `done`. Each failed lens gets
  coverage `{ status: 'not_covered', note: 'the hunter returned nothing', areas: 0 }`.
- Impact succeeded and no lens was routed: `done` with the existing reason
  `the change has no code or tests for any lens to hunt in`.
- Every hunter returned a wrong lens token: `done`. The hunters answered, so
  this is not E1. Each lens is `not_covered`, so the disposition is `manual_review`.

### The review gate

A ledger whose latest run escalated must give `hunted: false` from
`reviewStatus()` in `graphs/hunt/skills/bughunt/review-status.mjs`. That holds
even when an earlier run at the same head finished `done`.

The current code already does this. `saveRun` (`core/skills/findings/findings.mjs`)
keeps the earlier findings, coverage, and target when the status is not `done`.
It sets `ledger.status` and appends a run with `status: 'escalate'`.
`huntedHead()` returns null unless both the last run and the ledger are `done`.
The test checks this with a hand-written escalate result (a guard that passes
today). It also checks it end to end: real workflow result, then `saveRun`,
`writeLedger`, and `reviewStatus` on a temp git repo. That end-to-end case fails
today only because the workflow returns `done`.

## Files

- `graphs/hunt/workflows/bughunt-flow.js`: the only logic change. Put it in the
  `// ---------- graph ----------` section or in new helpers next to it.
- `spec/offering-capabilities.json`: update the `sha256` of the
  `graphs/hunt/workflows/bughunt-flow.js` workflow entry to the new file's
  SHA-256. `checkCatalogDrift` fails without this
  (`WORKFLOW_SHA_MISMATCH`). So do the `REGISTRY_MISMATCH` cases in
  `acceptance/codex-parity/cp-02f-native-graphs.test.mjs`.
- Optional: `graphs/hunt/README.md`, one sentence on the two new escalations.

Do not edit `spec/codex-parity-inventory.json`. It is a dated snapshot, and the
catalog pins its hash (`inventorySha256`). Its stale bughunt-flow `sha256` is
not checked.

## Constraints

- `graphs/hunt/tests/bughunt-flow.test.mjs:89-99` requires `function finish(`,
  the `runNode` block (from `// Returns the node's structured result`), and
  `function nodeFailure(` to stay byte-identical to
  `graphs/qa/workflows/harness-repair.js`. Do not edit them. Do not change
  `nodeFailure`'s own hint. The new hint is a separate constant in the graph
  section.
- Do not key anything on `lastNodeError`.
- The workflow rules still hold. No `Date.now()`, `Math.random()`, or argless
  `new Date()`. The `meta` stays a pure literal. The
  `const INJECTED_INPUT = null` line appears exactly once.
- No test that passes at `e69468a` may fail after the change. Check at least
  `graphs/hunt/tests/*.test.mjs`, `graphs/hunt/test-native/native-runner.test.mjs`,
  `acceptance/codex-parity/cp-02c-*`, `cp-02f-*`, `cp-02h-*`, and every test
  that loads the catalog, registry, or workflows. Run harness-style files
  (`await test(...)` from `scripts/workflow-harness.mjs`) as `node <file>` and
  count `  FAIL` lines: they exit 0 even when a case fails.
- Some tests already fail at `e69468a` on macOS, and a correct HF-01 does not
  change them: `graphs/hunt/tests/intake.test.mjs` (1 FAIL),
  `graphs/hunt/tests/native-refusal-status.test.mjs` (2),
  `tests/native-offering-catalog.test.mjs` (1), `tests/install-codex.test.mjs` (4),
  `graphs/build/tests/driver-codex.test.mjs` (1), and
  `acceptance/native-runtime/sa-02d-native-checkpoints.test.mjs` (19).
  They are out of scope. Do not try to fix them here.

## Non-goals

- No change to `findings.mjs`, `review-status.mjs`, or `gate.mjs`.
- No change to the native (Codex) runner, which already escalates on failed leaves.
- No retry of failed agents, and no auto-install.
- No change to how a single failed hunter, skeptic, referee, or reproducer is handled.
- No change to the `done` reason text.
