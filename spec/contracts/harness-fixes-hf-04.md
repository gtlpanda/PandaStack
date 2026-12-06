# HF-04: evidence.mjs recheck runs the flipped features' acceptance tests

Third of HF-02..HF-04 (background: spec/contracts/harness-fixes-hf-02.md). It depends on:
- HF-02's `intake.acceptance`;
- HF-03's `ledger.acceptance = [{ id, test, verdict, reason }]` and its disposition rules.

`evidence.mjs recheck` runs each `ledger.acceptance` test at the head, in the
sandbox the reproductions already use, and writes the verdict. /bughunt (SKILL.md
step 4.3) and the native runner (native-runner.mjs) already call `recheck` after
`findings.mjs save`, so no caller changes.

## Known limit: macOS stays manual_review

Acceptance runs require the same proved Linux non-root isolation as reproductions.
On macOS `isolation()` is false, and spec/contracts/hunt-verification-corrections.md
("Source export and isolation") forbids any unisolated fallback. So on macOS every
acceptance verdict is `ERROR` with the reason
`Required non-root execution isolation is unavailable`, and the disposition stays
`manual_review`: `<id> acceptance not run: Required non-root execution isolation is unavailable`.
This is correct, and it is not a defect for this feature to fix.

A pass on macOS would mean trusting acceptance evidence produced on a Linux host
(for example CI). That is a separate decision for the owner and is out of scope.

## Files a builder may edit

- graphs/hunt/skills/bughunt/evidence.mjs
- New implementation tests (new files only), and the progress entry.

No caller, SKILL.md, workflow, findings.mjs, catalog or frozen test changes.
graphs/autobuild/tool/lib is frozen for the builder: import from it, never edit it.

## Exports (evidence.mjs)

**`acceptanceVerdictOf(run) -> [verdict, reason]`.** Pure; the counterpart of
`verdictOf`. `run` is a run record shaped like the reproduction arm's result
(`{ exit, timedOut, error, ... }`). It decides in this order:
- not a plain object (null, undefined, a string, a number, an array) ->
  `['ERROR', 'the acceptance test could not run at the head: no run']`
- a truthy `error` ->
  `['ERROR', 'the acceptance test could not run at the head: <error>']`
- a truthy `timedOut` -> `['ERROR', 'the acceptance test timed out at the head']`
- `exit === 0` -> `['PASS', 'the acceptance test passes at the head']`
- an integer `exit` -> `['FAIL', 'the acceptance test fails at the head (exit <exit>)']`
- anything else (null, `'0'`, 0.5) ->
  `['ERROR', 'the acceptance test could not run at the head: no exit status']`

PASS happens exactly when `exit === 0` with no error and no timeout. The output
text never matters: a non-zero exit is FAIL even if the output says `VERIFY: PASS`.

**`acceptanceArgv(command, testFile) -> { argv } | { error }`.** Pure. It splits
`command` with `shellWords` from graphs/autobuild/tool/lib/shell-words.mjs (import
it) and appends `testFile`, so `('node --test', 'acceptance/x.test.mjs')` gives
`{ argv: ['node', '--test', 'acceptance/x.test.mjs'] }`. The result is run as an
argument list, never through a shell. It returns `{ error: <non-empty string> }`
(and no `argv`) for each of these:
- `command` is not a string, or is blank;
- `shellWords` throws (for example an unterminated quote);
- it yields no words;
- any word contains one of `` $ ` < > | & ; ( ) `` or a newline. This also refuses
  `bash -c '...'`, because shellWords inlines its script between `(` and `)`;
- the first word is a `NAME=value` assignment;
- `testFile` is not a plain repo-relative path: a non-empty string with no leading
  `/`, no `\`, no NUL, no `..` segment, no segment starting with `-`, and normalized.

The command is trusted only because it comes from autobuild.json at the merge-base,
which HF-02 requires to be unchanged. evidence.mjs still never runs shell text.

## recheck(stateDir, opts)

After the existing reproduction and fix rechecks, if `ledger.acceptance` is a
non-empty list, recheck handles each entry in ledger order:

1. **The flip must be in the intake.** Look in `intake.acceptance.flips` (the
   intake.json in the state dir) for a flip with the same `id` AND `test`. If
   there is none: `['ERROR', 'the intake at this head does not list this flip']`,
   and nothing runs.
2. **Find the runner at the merge-base.** Read `autobuild.json` and
   `intake.acceptance.file` from git at `intake.target.mergeBase`. Find the feature
   by `id`, and take its `testKind`, then `runners[testKind].command`. Any failure
   gives `acceptanceVerdictOf({ error })`, whose reason starts with
   `the acceptance test could not run at the head: `. Failures include: unreadable
   or unparseable files, the feature missing, no runner, and a command that is not
   a string. The runner is checked before isolation, so on macOS a broken runner
   reports the runner reason.
3. **Build the argv** with `acceptanceArgv(command, test)`. An `{error}` gives
   `acceptanceVerdictOf({ error })`.
4. **Check isolation.** If `isolation().pidns` is not true:
   `['ERROR', 'Required non-root execution isolation is unavailable']`. That reason
   is exact, with no prefix. Nothing is exported or spawned.
5. **Run it** the way a reproduction arm runs:
   - export the head commit's tree into a private temp dir outside every .git
     directory (`privateTempDir` + `exportTree`);
   - refuse a symlinked test path (`unsafeTestPath`), and a test missing from the
     export (an error);
   - link dependencies (`linkDeps`);
   - capture output through the retention relay with `--receipt` (`armCapture`, the
     `CAPTURE_JS relay` argv, `captureResult`);
   - wrap the argv with `wrapIsolation` (`wrap`), the only spawn path;
   - spawn with cwd at the export root and `env: sandboxEnv()`;
   - apply the timeout `opts.timeoutMs` (default `DEFAULT_TIMEOUT_MS`, the same as
     reproductions), with kill on timeout.

   Then build the run record as `runArmIn` does: `error` from an incomplete capture
   receipt, a spawn error that is not a timeout, or exit 126/127 ("the runner could
   not start"); `timedOut` from `ETIMEDOUT`, or a kill after the limit; `exit` is
   the status. Classify the record with `acceptanceVerdictOf`. So an exit 0 without
   a complete capture receipt is ERROR, never PASS. Anything thrown is
   `acceptanceVerdictOf({ error: e.message })`. The export is always removed.
6. **Record the result.** Write `verdict` and `reason` into that entry, keeping its
   other keys, and write the ledger after each entry (as findings are), so a recheck
   that is cut off keeps what it proved. Print one line:
   `RECHECK ACCEPTANCE <id>: <verdict> (<reason>)`.

Acceptance runs never count as corrections. recheck's last line stays
`RECHECK: PASS` or `RECHECK: CORRECTED <n>`, exactly as today, because
native-runner.mjs gates on it with a regex. A ledger without acceptance rechecks
byte-for-byte as before.

## Constraints

- No unisolated, network-only, root or "trust the flag" fallback.
- No command taken from the PR. The runner words come only from the merge-base
  autobuild.json, and the test path from the intake.
- Each run executes the head commit's test file exactly. HF-02 already refused any
  PR that changed it.
- No change to reproduction or repair behavior, VERDICTS, or evidence/F<n>.json.
  An acceptance run writes no F<n>.json. Its retained log lives under
  evidence/logs like any other capture.

## Non-goals

- A macOS pass (see the known limit).
- Running the whole gate, or tests of features that were not flipped.
- Changing how /bughunt or the native runner sequence save, recheck and report.

## Frozen acceptance

acceptance/harness-fixes/hf-04-acceptance-evidence.test.mjs (node:test, 15 cases).
It uses a real git fixture (base and head commits, with autobuild.json runners and
a features file). It hand-writes intake.json and a done ledger, and calls `recheck`.

- **Pure, every platform:**
  - the classifier table;
  - a combinatorial check that PASS happens exactly when `exit === 0` with no error
    and no timeout;
  - the argv for plain commands;
  - argv refusals (`&&`, `;`, `|`, `>`, `<`, `&`, an assignment, `$HOME`, backticks,
    `$(...)`, `bash -c`, a subshell, an unterminated quote, and bad test paths).
- **No isolation, every platform.** On macOS it is natural; on Linux the probe is
  faked to fail. ERROR with the exact reason, nothing spawned, disposition
  `manual_review` with exact reasons, and the last line `RECHECK: PASS`.
- **Runner errors before isolation:** a chained command, and an unknown testKind.
- **Faked isolation, never skipped.** A successful probe and the one sandboxed
  spawn are faked with `syncBuiltinESMExports`, so the verdict logic runs on macOS
  too. The memoized probe is primed under a non-root `process.getuid`, which is
  restored before the run, because evidence ownership checks compare file owners
  with the real uid. They cover:
  - a flip the intake does not list;
  - exit 1 with "pass"-looking output is FAIL, giving `changes_requested`;
  - exit 0 is PASS, with the argv ending `node --test <test>`, cwd an export of the
    head (its features file shows `passes: true`), and a non-allowlisted variable
    stripped from env, giving `pass`;
  - ETIMEDOUT is ERROR "timed out";
  - exit 0 without a receipt, and exit 127, are ERROR;
  - several entries are recorded in order.
- **CLI.** `node evidence.mjs recheck <dir>` exits 0 and ends `RECHECK: PASS`. The
  expected verdict follows the product's own `isolation()`: PASS where it isolates,
  ERROR with the isolation reason elsewhere.
- **Real sandbox.** It skips unless `isolation().pidns` is true (keyed to the
  product's probe, never `process.platform`). A really passing test is PASS and a
  really failing one is FAIL.
- **Guard:** a ledger without acceptance rechecks to exactly `['RECHECK: PASS']`.
