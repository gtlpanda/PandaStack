# HF-03: acceptance-settled coverage, the ledger field, and the disposition

Second of HF-02..HF-04 (background: spec/contracts/harness-fixes-hf-02.md). Depends
on HF-02's `intake.acceptance = null | { file, flips: [{ id, test }] }`.

HF-03 makes three changes:
1. In the graph, a hunter's `not_covered` area that names the acceptance file no
   longer makes its lens partial.
2. The ledger carries the flips, with a verdict for each.
3. The disposition reads those verdicts.

Until HF-04 writes verdicts, every flip is `null`, so an autobuild PR is
`manual_review` with an explicit `<id> acceptance not run: no run was recorded`.
It is no longer "regression partly covered".

## Precondition the owner must meet first (catalog sha)

Any byte change to graphs/hunt/workflows/bughunt-flow.js fails two frozen gate cases
in acceptance/codex-parity/cp-01b-catalog-v2-production.test.mjs: "entry and
workflow hashes equal the bytes on disk" and "the drift guard passes on the
production root" (WORKFLOW_SHA_MISMATCH). This was measured: appending one comment
line failed exactly those two cases. Updating the sha brought the codex-parity and
native-runtime suites back to the same failing-test set as HEAD.

The sha lives in spec/offering-capabilities.json, under the frozen `spec`
directory. Before HF-03 runs, the owner must add `spec/offering-capabilities.json`
to autobuild.json `writable`. HF-01 also edits bughunt-flow.js, so it moves the
same sha. Whichever lands second recomputes it.

## Files a builder may edit

- graphs/hunt/workflows/bughunt-flow.js
- core/skills/findings/findings.mjs
- spec/offering-capabilities.json: exactly one value, the `sha256` of the
  `workflows[]` row whose `source` is `graphs/hunt/workflows/bughunt-flow.js`, set
  to the SHA-256 of the new file bytes. No other byte. Leave
  spec/codex-parity-inventory.json alone: it is a historical snapshot whose own hash
  is pinned as `inventorySha256`.
- New implementation tests (new files only), and the progress entry.

No SKILL.md, agent file or lens file changes; their hashes and drift tests are
pinned. Keep `finish`, `runNode` and `nodeFailure` byte-identical (shared with
graphs/qa/workflows/harness-repair.js). Keep the findings "shared" block
byte-identical between bughunt-flow.js and findings.mjs: every findings.mjs change
here is outside that block.

## 1. The graph (bughunt-flow.js)

**The acceptance file.** `IN.acceptance.file` counts only when `IN.acceptance` is an
object and `file` is a non-empty string. Otherwise there is no acceptance file:
`null`, `undefined`, `{ file: '' }` and `{ file: 7 }` all behave exactly as today.

**Which area is settled.** A hunter coverage entry is settled when both hold:
- its `status` is `not_covered`;
- its `area` contains the acceptance file as a whole path, matched case-sensitively.
  The character before the match is the start of the string or a character outside
  `[A-Za-z0-9._/-]`. The text after it is the end of the string, or a character
  outside `[A-Za-z0-9_/-]` that is not a `.` followed by a character in
  `[A-Za-z0-9_/-]`.
  - Matches: `` `features-x.json`: passes flips ``, `flags in features-x.json.`,
    `features-x.json`, `passes flags (features-x.json)`.
  - Never matches: `old-features-x.json`, `features-x.json.bak`,
    `docs/features-x.json`, `features-x.jsonl`, `FEATURES-X.JSON`.

**The lens entry.** For each hunter that returned with the right lens token:
- `settled` = the number of settled entries;
- `open` = the `not_covered` entries minus `settled`;
- `status` is `partial` when `open > 0` or the hunter listed no areas and no
  findings, as today. Otherwise it is `covered`.

`note` joins the non-empty parts with `; `, in this order:
1. today's text: `<open> area(s) not examined`, else
   `the hunter listed no areas examined`, else nothing;
2. `<settled> area(s) settled by acceptance runs` when `settled > 0`.

The entry gets a `settled: <n>` key only when `n > 0`. Every other entry keeps
today's exact shape `{ lens, status, note, areas }`, which frozen tests compare
with deepEqual. Any other `not_covered` area still makes the lens partial.

**The hunter prompt.** When there is an acceptance file, `huntPrompt` (every lens)
contains one line that names the file and the exact phrase
`checked by acceptance runs`. The prototype used:
`The passes flags in <file> are checked by acceptance runs that /bughunt executes at the head; you need not verify them.`
With no acceptance file, the prompt does not contain the phrase.

## 2. The ledger (findings.mjs)

`ledger.acceptance` is absent, `null`, or a list of
`{ id, test, verdict, reason }`.
- `verdict` is `null` (not run), `'PASS'`, `'FAIL'` or `'ERROR'`.
- `reason` is `null` or a string.
- Absent and `null` mean the same: no acceptance.

**`saveRun(ledger, intake, result, at, started)`.**
- A finished run (`result.status === 'done'`) sets `acceptance` to
  `intake.acceptance.flips.map(({ id, test }) => ({ id, test, verdict: null, reason: null }))`.
  Earlier verdicts are reset, because `evidence.mjs recheck` always follows a save.
- If the intake has no flips, the field is `null` (or absent): a stale list never
  survives a finished run.
- A run that did not finish keeps `ledger.acceptance` as it was, the same way it
  keeps findings, coverage and target.
- `emptyLedger` need not change.

**`ledgerProblems(l)`.** It accepts absent, `null`, `[]` and well-formed entries.
Every problem it reports about this field is a string starting with `acceptance`.
It reports a problem for each of these:
- the value is neither a list nor `null`;
- an entry that is not an object;
- `id` is not a non-empty string;
- `test` is not a non-empty string;
- `verdict` is not one of `null`, `PASS`, `FAIL`, `ERROR` (case-sensitive; a missing
  key is a problem);
- `reason` is neither `null` nor a string (a missing key is a problem);
- a duplicate `id`.

Other keys on an entry are not validated. `writeLedger` and `readLedger` already
refuse a ledger with problems.

## 3. The disposition (findings.mjs `disposition`)

In order:
1. Unchanged: a run that stopped is `manual_review`
   `['the last run stopped: <reason>']`, whatever the verdicts are.
2. `changes_requested` when there is any actionable finding (unchanged rule) or any
   verdict `FAIL`. `because` is the actionable finding ids, then
   `<id> acceptance test fails at the head` for each FAIL, in ledger order.
3. `manual_review` when there is an unsettled finding, an uncovered lens, or any
   verdict that is not PASS. `because` is the unsettled ids, then the uncovered-lens
   reasons, then one reason per non-PASS verdict, in ledger order:
   - verdict `null` (or missing): `<id> acceptance not run: no run was recorded`
   - verdict `ERROR`: `<id> acceptance not run: <reason>`, or
     `<id> acceptance not run: no reason was recorded` when `reason` is
     null or empty
4. Otherwise `pass`. All-PASS adds nothing, so `pass` stays reachable.

A FAIL can never yield `pass`. ERROR and null can never yield `pass`.

## Non-goals

- Running tests or writing verdicts (HF-04).
- Report rendering: `renderReport` shows the reasons through `disposition` and
  needs no change.
- Changing HUNT_SCHEMA. The hunter's `coverage[].area` stays free text.
- Anything HF-01 owns: escalation when every hunter fails, and the status of a
  run in which no hunter returned.

## Frozen acceptance

acceptance/harness-fixes/hf-03-acceptance-disposition.test.mjs (node:test, 21 cases,
none skipped). Every workflow case keeps at least one hunter returning. It
asserts the run ends `done` and inspects only the regression lens entry, never
whole coverage arrays. The test copies its small fixtures from graphs/hunt/tests/bughunt-flow.test.mjs
rather than importing them.

New behavior (15 cases, all failing before HF-03):
- a settled area;
- delimiter variants;
- settled next to open;
- the prompt line;
- saveRun copies the flips and resets verdicts;
- saveRun with no flips leaves none;
- rejection of a malformed acceptance;
- writeLedger refuses a malformed one and round-trips a sound one;
- disposition FAIL, ERROR, null, FAIL precedence after finding ids, and the
  manual-review order;
- the chain workflow -> saveRun -> disposition (manual review, then pass after PASS);
- `findings.mjs save` CLI.

Regression guards (6 cases named `guard: ...`, passing before and after):
- no acceptance file keeps partial;
- other and lookalike areas stay partial;
- a covered area naming the file adds no `settled`;
- a stopped run keeps the earlier acceptance;
- valid shapes are accepted;
- all-PASS gives pass, and a stopped run is still manual review first.
