# Harness fixes autobuild progress

Batch: HF-01..HF-05 (failed-hunt escalation, acceptance-flip evidence, install gate warning).
Contracts and frozen acceptance tests were written and verified to fail on e69468a before this run;
each passed against a throwaway prototype that was not committed.

macOS limit: hunt evidence needs Linux isolation, so HF-04 verdicts are ERROR on macOS (by contract).

## HF-01

Implemented the two structural failed-hunt escalation paths before merge/downstream work. Prior findings and shared helpers remain unchanged; only the bughunt workflow SHA-256 was updated in the catalog. No tests, frozen inputs, provider behavior, isolation, Git controls, flags or staging were changed. Engineering decisions are recorded under HF-01 in DECISIONS.md.

### Verification

Commands ran from the repository root. Full output is retained under `logs/evidence/hf-01/` (gitignored). Harness-style outputs were checked for `  FAIL` lines even when exit status was 0.

| Command | Exit | Result |
| --- | --- | --- |
| `node --test acceptance/harness-fixes/hf-01-failed-hunt.test.mjs` (before implementation) | 1 | 6 passed, 14 failed; `expected escalate, got done` |
| `node --test acceptance/harness-fixes/hf-01-failed-hunt.test.mjs` (after implementation) | 0 | 20 passed, 0 failed |
| `node --test tests/findings.test.mjs` | 0 | 39 harness cases passed; 0 FAIL lines |
| `node --test acceptance/codex-parity/*.test.mjs` | 0 | 710 passed, 0 failed, 0 skipped |
| `node graphs/hunt/tests/bench.test.mjs` | 0 | 16 passed; 0 FAIL lines |
| `node graphs/hunt/tests/bughunt-flow.test.mjs` | 0 | 59 passed; 0 FAIL lines |
| `node graphs/hunt/tests/codex-hook.test.mjs` | 0 | 19 passed; 0 FAIL lines |
| `node graphs/hunt/tests/evidence.test.mjs` | 0 | 12 passed; 0 FAIL lines; 14 platform skips reported by unchanged tests |
| `node graphs/hunt/tests/gate-pr-first.test.mjs` | 0 | 4 passed; 0 FAIL lines |
| `node graphs/hunt/tests/gate.test.mjs` | 0 | 23 passed; 0 FAIL lines |
| `node graphs/hunt/tests/intake.test.mjs` | 0 | 25 passed; 1 FAIL lines |
| `node graphs/hunt/tests/monorepo-evidence.test.mjs` | 0 | 0 passed; 0 FAIL lines; 1 platform skips reported by unchanged tests |
| `node graphs/hunt/tests/native-refusal-status.test.mjs` | 0 | 21 passed; 2 FAIL lines |
| `node graphs/hunt/tests/native-runner.test.mjs` | 0 | 1 passed; 0 FAIL lines |
| `node graphs/hunt/tests/repair.test.mjs` | 0 | 11 passed; 0 FAIL lines; 18 platform skips reported by unchanged tests |
| `node tests/reference-closure-catalog.test.mjs` | 0 | 0 FAIL lines |
| `node tests/native-preflight-cli.test.mjs` | 0 | 0 FAIL lines |
| `node tests/native-graph-host.test.mjs` | 0 | 0 FAIL lines |
| `node tests/lint-skills.test.mjs` | 0 | 0 FAIL lines |
| `node tests/install-codex.test.mjs` | 0 | 4 FAIL lines |
| `node tests/dev-native.test.mjs` | 0 | 0 FAIL lines |
| `node tests/inspect-offering.test.mjs` | 0 | 0 FAIL lines |
| `node tests/codex-skill-install.test.mjs` | 0 | 0 FAIL lines |
| `node tests/native-offering-catalog.test.mjs` | 0 | 1 FAIL lines |
| `node tests/native-catalog-drift.test.mjs` | 0 | 0 FAIL lines |
| `node tests/qa-gate-proof-ref.test.mjs` | 0 | 0 FAIL lines |
| `node tests/install-plan.test.mjs` | 0 | 0 FAIL lines |
| `node tests/blueprint-native.test.mjs` | 0 | 0 FAIL lines |
| `node tests/native-graph-host-prompt-size.test.mjs` | 0 | 0 FAIL lines |
| `node tests/host-wiring-proof-ref.test.mjs` | 0 | 0 FAIL lines |
| `git diff --check` | 0 | No whitespace errors |

`graphs/hunt/tests/native-runner.test.mjs` invokes `node --test graphs/hunt/test-native/native-runner.test.mjs`; that child exited 0. Static scope/catalog checks passed: only the contracted workflow hash differs in catalog data; only the two product files and the required progress/decision files differ. Sanity review: data flow PASS, edge/error handling PASS, security/isolation PASS, consistency PASS, missing pieces PASS (`sanity.json`).

### Additional regression failures and limits

The additional checks have eight FAIL lines across four files, matching the counts documented in the frozen HF-01 contract. This session did not independently rerun the original baseline revision and does not claim the entire regression suite is green. Exact failure excerpts:

```text
node graphs/hunt/tests/intake.test.mjs (exit 0, 1 FAIL)
  FAIL the current branch against main: the intake file, the key, the SHAs, and an analysis tree at the head
       assert.ok(doc.tree.startsWith(join(repo, '.git', 'bughunt', doc.key)))
```
```text
node graphs/hunt/tests/native-refusal-status.test.mjs (exit 0, 2 FAIL)
  FAIL native adoption: static generic hashes and host identities are all required
       Saved refusal evidence does not match the reviewed binding.
  FAIL native admission: corrupt optional status preserves the known typed refusal
       actual REFUSAL_STATE_INVALID; expected NATIVE_HUNT_REFUSED
```
```text
node tests/install-codex.test.mjs (exit 0, 4 FAIL)
  FAIL Codex dry-run changes nothing; install is limited to the eligible skills and idempotent
  FAIL Codex preserves foreign skills, backs up conflicts and restores them on uninstall
  FAIL Codex uninstall preserves a replacement and keeps its backup for later recovery
  FAIL Codex custom absolute target works without HOME and honors supported skip names
       error: --codex refuses symlinked directory /var; existing shared skill links can be used as-is, or choose a real PANDASTACK_CODEX_SKILLS_DIR
```
```text
node tests/native-offering-catalog.test.mjs (exit 0, 1 FAIL)
  FAIL static source refusal and wrong targets never open their external SKILL contents
       actual path starts /private/var/folders/; expected path starts /var/folders/
```

The unchanged evidence/repair suites report their own Linux-isolation skips on macOS; no test was manually skipped and no unisolated fallback was added. Scripted agents and fake provider fixtures establish workflow behavior only, not live model quality or secure held-out evaluation. No live providers, fallback, or blocked reproductions were run. Full regressions and broad review remain pending for the PR. The outer harness owns the commit gate, feature pass flag, staging and commit; this session stops with the implementation uncommitted.

## HF-01 — Failed-hunt escalation revalidated

Iteration 2 (2026-12-05) addresses the host's progress-entry feedback. The
existing implementation passed the frozen acceptance test before any edits in
this iteration, so product code and its catalog pin were retained. Reproduced
the host heading predicate failure: the earlier `## HF-01` heading did not
start with `## HF-01 ` as required. This appended titled entry fixes that
format without changing the frozen host or discarding the earlier record.
Engineering rationale is recorded in DECISIONS.md.

Fresh verification output is under `logs/evidence/hf-01-iteration-2/`
(gitignored). Commands ran from the repository root:

| Command | Exit | Result |
| --- | --- | --- |
| `node --test acceptance/harness-fixes/hf-01-failed-hunt.test.mjs` | 0 | 20 passed, 0 failed |
| `node graphs/hunt/tests/bughunt-flow.test.mjs` | 0 | 59 passed, 0 FAIL lines |
| `node graphs/hunt/tests/evidence.test.mjs` | 0 | 12 passed, 0 FAIL lines; 14 built-in Linux-isolation platform skips |
| `node graphs/hunt/tests/gate.test.mjs` | 0 | 23 passed, 0 FAIL lines |
| `node --test tests/findings.test.mjs` | 0 | 39 harness cases passed, 0 FAIL lines |
| `node --test acceptance/codex-parity/*.test.mjs` | 0 | 710 passed, 0 failed, 0 skipped |
| `node --input-type=module` (exact host progress-heading predicate) | 1 before / 0 after | Reproduced missing titled entry, then verified this entry is recognized |
| `python3` (catalog hash and tracked-file integrity checks) | 0 | Catalog differs only in the matching workflow SHA-256; this iteration changes only the progress and decision logs |
| `git diff --check` | 0 | No whitespace errors |

Static sanity review of the retained implementation: data flow PASS (both
early returns precede merge); edge/error handling PASS (first matching string
error, including empty strings); security/isolation PASS (no new execution
path); consistency PASS (exact contracted reasons and matching catalog hash);
missing pieces PASS (frozen acceptance covers result shape, preserved prior
findings, shared-helper parity and the review-status gate).

No tests were edited or manually skipped. Frozen files and the retained
product changes were unchanged during this iteration. No live provider calls,
provider fallback, blocked reproductions, new worktrees, staging, commits or
feature-pass changes were performed. Mocked tests establish workflow behavior
only. Earlier additional regression failures remain documented above; this
iteration does not claim they are resolved. Full regressions and broad review
remain pending for the PR. The outer harness reruns the commit gate and owns
pass flags, staging and commits.

## HF-02 — Detect acceptance-only feature flips

Implemented only the selected HF-02 contract in intake.mjs, starting from clean
HEAD `921a56d` on `harness-fixes`. Intake now always emits `acceptance`: ordered
`{file, flips: [{id, test}]}` for validated false-to-true flips, otherwise null.
Configuration, features and test identity are read from committed merge-base/head
objects through the existing hook-free Git wrapper. The comparison imports the
frozen autobuild helper. Added new implementation tests; all existing tests,
frozen files, workflow/catalog pins and isolation paths remain unchanged.
Engineering decisions are recorded in DECISIONS.md.

Verification output is under `logs/evidence/hf-02/` (gitignored). Commands ran
from the repository root; harness output was checked for FAIL lines, including
commands that return exit 0 on failure.

| Command | Exit | Result |
| --- | --- | --- |
| `node --test acceptance/harness-fixes/hf-02-intake-acceptance.test.mjs` (before implementation) | 1 | 0 passed, 24 failed: `acceptance` was undefined / `intake.json always carries the acceptance field` |
| `node --test acceptance/harness-fixes/hf-02-intake-acceptance.test.mjs` (after implementation) | 0 | 24 passed, 0 failed, 0 skipped |
| `node --test graphs/hunt/tests/intake-acceptance.test.mjs` | 0 | 5 passed, 0 failed, 0 skipped |
| `node graphs/hunt/tests/bughunt-flow.test.mjs` | 0 | 59 passed, 0 FAIL lines |
| `node graphs/hunt/tests/evidence.test.mjs` | 0 | 12 passed, 0 FAIL lines; 14 built-in Linux-isolation platform skips |
| `node graphs/hunt/tests/gate.test.mjs` | 0 | 23 passed, 0 FAIL lines |
| `node --test tests/findings.test.mjs` | 0 | 39 harness cases passed, 0 FAIL lines |
| `node --test acceptance/codex-parity/*.test.mjs` | 0 | 710 passed, 0 failed, 0 skipped |
| `python3` (scope, index and provenance checks) | 0 | Only permitted HF-02 files changed; other tracked files and staging unchanged |
| `git diff --check` | 0 | No whitespace errors |

Static sanity review: data flow PASS, edge/error handling PASS,
security/isolation PASS, consistency PASS, missing pieces PASS. The independent
read-only reviewer found no defects; this is static review, not runtime isolation
certification. A supplemental `ps` process-inventory check was denied by the
sandbox (exit 1, `operation not permitted: ps`); test completion and exit codes
were collected through the original command sessions.

No test was edited or manually skipped. No live providers, provider fallback,
blocked reproductions or unisolated execution paths were introduced or run.
Mocked regressions establish workflow behavior only. Full regressions and broad
review remain pending for the PR, including earlier failures documented above.
The outer harness owns the commit gate, pass flags, staging and commits; this
builder stops with the four HF-02 files uncommitted.

## HF-03 — Acceptance coverage and ledger disposition

Implemented only HF-03 from clean HEAD `0eee152` on `harness-fixes`.
Returning hunters with valid lens tokens now settle not_covered areas naming
the literal acceptance file with the contracted path boundaries. Other areas
and empty coverage remain partial. Prompts identify the acceptance file.
Finished saves copy the flips with null verdict/reason, clearing stale verdicts;
stopped saves preserve the earlier list. Ledger validation rejects malformed
acceptance entries. Disposition requests changes for FAIL, requires manual
review for ERROR or unrun tests, and permits pass when all verdicts are PASS.
The workflow catalog edit is exactly its new SHA-256 value. Added six boundary
tests in a new file; no existing test, shared helper or frozen input was edited.
Engineering decisions are recorded under HF-03 in DECISIONS.md.

Verification logs and receipts are in `logs/evidence/hf-03/` (gitignored).
Commands ran from the repository root. Harness-style output was checked for
FAIL lines independently of exit status.

| Command | Exit | Result |
| --- | --- | --- |
| `node --test acceptance/harness-fixes/hf-03-acceptance-disposition.test.mjs` (before implementation) | 1 | 6 passed, 15 failed; settled areas remained partial and acceptance verdicts were ignored |
| `node --test graphs/hunt/tests/acceptance-disposition.test.mjs` (before implementation) | 1 | 2 passed, 4 failed; literal-path settlement, malformed fields, clearing flips and missing-verdict handling |
| `node --test acceptance/harness-fixes/hf-03-acceptance-disposition.test.mjs graphs/hunt/tests/acceptance-disposition.test.mjs` (after implementation) | 0 | 27 passed: all 21 frozen acceptance cases and 6 new cases; 0 failed, 0 skipped |
| `node graphs/hunt/tests/bughunt-flow.test.mjs` | 0 | 59 passed, 0 FAIL lines |
| `node graphs/hunt/tests/evidence.test.mjs` | 0 | 12 passed, 0 FAIL lines; 14 built-in Linux-isolation platform skips |
| `node graphs/hunt/tests/gate.test.mjs` | 0 | 23 passed, 0 FAIL lines |
| `node --test tests/findings.test.mjs` | 0 | 39 harness cases passed, 0 FAIL lines |
| `node --test acceptance/codex-parity/*.test.mjs` | 0 | 710 passed, 0 failed, 0 skipped |
| `python3` (scope, shared-block, catalog and staging integrity checks) | 0 | Only allowed tracked files changed; catalog differs by exactly the workflow hash; frozen tracked files and staging unchanged |
| `git diff --check` | 0 | No whitespace errors |

Local static sanity review: data flow PASS, edge/error handling PASS,
security/isolation PASS, consistency PASS, missing pieces PASS. Supporting
details are in `sanity.json`; source-integrity evidence is in `integrity.json`.
These are static and mocked workflow checks, not runtime isolation certification
or live model-quality evidence. HF-04 still owns running acceptance tests and
writing their verdicts; unrun flips correctly require manual review meanwhile.

No test was edited or manually skipped. No live provider calls, provider
fallback, blocked reproductions, new worktrees, staging, commits or pass-flag
changes were performed. No isolation behavior or prior gate was changed.
Full regressions and broad review remain pending for the PR, including earlier
failures documented above. The outer harness owns the commit gate, pass flags,
staging and commits; this builder stops with HF-03 uncommitted.
