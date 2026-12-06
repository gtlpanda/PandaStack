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

## HF-04 — Recheck flipped acceptance tests in isolation

Implemented only HF-04 from clean HEAD `bbebe9d` on `harness-fixes`, following
AGENTS.md, CLAUDE.md, the selected feature list and the frozen HF-04 contract.
Acceptance entries must match the intake by id and test. Runner commands come
from merge-base Git blobs and become validated argument lists. Tests run from
the head export through the existing isolation and receipt-backed capture path.
Each verdict is saved in ledger order without changing correction counts or the
final RECHECK line. Missing isolation stays ERROR/manual_review. No acceptance
run writes F<n>.json. Engineering decisions are recorded in DECISIONS.md.

Verification logs and receipts are in `logs/evidence/hf-04/` (gitignored).
Commands ran from the repository root. Harness-style output was checked for
FAIL lines independently of exit status.

| Command | Exit | Result |
| --- | --- | --- |
| `node --test acceptance/harness-fixes/hf-04-acceptance-evidence.test.mjs` (before implementation) | 1 | 1 passed, 13 failed, 1 built-in isolation skip; missing classifier/argv exports and unchanged null verdicts |
| `node --test graphs/hunt/tests/acceptance-evidence-boundaries.test.mjs` (before implementation) | 1 | 0 passed, 5 failed; missing exports |
| `node --test acceptance/harness-fixes/hf-04-acceptance-evidence.test.mjs graphs/hunt/tests/acceptance-evidence-boundaries.test.mjs` (after implementation) | 0 | 19 passed, 0 failed: 14 frozen acceptance cases and 5 new boundary cases; 1 built-in real-isolation skip |
| `node graphs/hunt/tests/bughunt-flow.test.mjs` | 0 | 59 passed, 0 FAIL lines |
| `node graphs/hunt/tests/evidence.test.mjs` | 0 | 12 passed, 0 FAIL lines; 14 built-in Linux-isolation skips |
| `node graphs/hunt/tests/gate.test.mjs` | 0 | 23 passed, 0 FAIL lines |
| `node --test tests/findings.test.mjs` | 0 | 39 harness cases passed, 0 FAIL lines |
| `node --test acceptance/codex-parity/*.test.mjs` | 0 | 710 passed, 0 failed, 0 skipped |
| `python3` (tracked-file hashes, capture extraction, log and index checks) | 0 | Frozen tracked files and staging unchanged; shared capture body matches HEAD after the mechanical extraction |
| `git diff --check` | 0 | No whitespace errors |

Local static sanity review: data flow PASS, edge/error handling PASS,
security/isolation PASS, consistency PASS, missing pieces PASS. Details are
recorded in `sanity.json` and `integrity.json`. Mocked wiring verifies runner
argv, head exports, environment filtering, timeout/receipt classification and
ordered ledger writes; it does not certify actual Linux isolation or live model
quality. The real-isolation case skipped according to the product probe on
this macOS host. No test was edited or manually skipped, and the incomplete
capture hardening is limited to acceptance; reproduction behavior is preserved.

No live providers, provider fallback, blocked reproductions, new worktrees,
staging, commits, pass-flag changes, caller changes or catalog changes were
performed. Full regressions and broad review remain pending for the PR,
including the earlier additional failures recorded above. The outer harness
owns the commit gate, pass flags, staging and commits; this builder stops with
HF-04 uncommitted.

## HF-04 — Retained implementation revalidated

This session inherited the uncommitted HF-04 implementation, its five boundary
tests and the preceding progress record at HEAD `bbebe9d`. Before any edits,
the frozen acceptance test passed 14 cases with one built-in real-isolation
skip. No new failing baseline was manufactured and no product or test edits
were needed. This session appends only decision/progress documentation; the
retained product diff remains confined to `graphs/hunt/skills/bughunt/evidence.mjs`.

Fresh output is under `logs/evidence/hf-04-revalidation/` (gitignored).
Commands ran from the repository root:

| Command | Exit | Result |
| --- | --- | --- |
| `node --test acceptance/harness-fixes/hf-04-acceptance-evidence.test.mjs` | 0 | 14 passed, 0 failed; 1 built-in real-isolation skip |
| `node --test graphs/hunt/tests/acceptance-evidence-boundaries.test.mjs` | 0 | 5 passed, 0 failed, 0 skipped |
| `node graphs/hunt/tests/bughunt-flow.test.mjs` | 0 | 59 passed, 0 FAIL lines |
| `node graphs/hunt/tests/evidence.test.mjs` | 0 | 12 passed, 0 FAIL lines; 14 built-in Linux-isolation skips |
| `node graphs/hunt/tests/gate.test.mjs` | 0 | 23 passed, 0 FAIL lines |
| `node --test tests/findings.test.mjs` | 0 | 39 harness cases passed, 0 FAIL lines |
| `node --test acceptance/codex-parity/*.test.mjs` | 0 | 710 passed, 0 failed, 0 skipped |
| `python3` (log, shared capture, tracked-file and index checks) | 0 | No harness FAIL lines; capture extraction matches HEAD after mechanical substitutions; frozen tracked files and staging unchanged |
| `git diff --check` | 0 | No whitespace errors |

Static sanity review: data flow PASS, edge/error handling PASS,
security/isolation PASS, consistency PASS, missing pieces PASS. An independent
read-only reviewer also found no concrete defects. Review and integrity
receipts are `sanity.json` and `integrity.json` in the evidence directory.
These checks establish mocked wiring and static behavior, not actual Linux
isolation or live model quality. macOS remains ERROR/manual_review for actual
acceptance runs when required isolation is unavailable.

No existing test or frozen file was edited, no test was manually skipped, and
no isolation fallback, live provider call, blocked reproduction, new worktree,
staging, commit or pass-flag change was performed. Full regressions and broad
review remain pending for the PR, including previously documented additional
failures. The outer harness owns pass flags, staging, commits and the commit
gate. HF-04 is ready for that handoff with its implementation uncommitted.

## HF-05 — Warn when Claude settings omit the review gate

Implemented only HF-05 from clean HEAD `5f4e93d` on `harness-fixes`, after
reading AGENTS.md, CLAUDE.md, the selected feature list, this progress file and
spec/contracts/harness-fixes-hf-05.md. The product diff is confined to install.sh.
The post-link check warns on stderr when the effective Claude settings file
lacks the literal gate substring, subject to the contracted skip/dry-run rules.
It resolves settings symlinks without Node and prints the absolute effective
path plus the exact unexpanded hook JSON. Skipped settings are never written.
Existing merge messages, Codex gate behavior and hunt isolation are preserved.
Engineering decisions are recorded under HF-05 in DECISIONS.md.

Verification output and supplemental probes are under `logs/evidence/hf-05/`
(gitignored). Commands ran from the repository root; harness-style output was
checked for FAIL lines independently of exit status.

| Command | Exit | Result |
| --- | --- | --- |
| `node --test acceptance/harness-fixes/hf-05-install-gate-warning.test.mjs` (before implementation) | 1 | 10 passed, 6 failed, 0 skipped; all W1-W6 expected the pinned warning exactly once, actual 0 |
| `node --test acceptance/harness-fixes/hf-05-install-gate-warning.test.mjs` (after implementation) | 0 | 16 passed, 0 failed, 0 skipped |
| `node graphs/hunt/tests/bughunt-flow.test.mjs` | 0 | 59 passed, 0 FAIL lines |
| `node graphs/hunt/tests/evidence.test.mjs` | 0 | 12 passed, 0 FAIL lines; 14 built-in Linux-isolation platform skips |
| `node graphs/hunt/tests/gate.test.mjs` | 0 | 23 passed, 0 FAIL lines |
| `node --test tests/findings.test.mjs` | 0 | 39 harness cases passed, 0 FAIL lines |
| `node --test acceptance/codex-parity/*.test.mjs` | 0 | 710 passed, 0 failed, 0 skipped |
| `python3 logs/evidence/hf-05/settings-path-checks.py` | 0 | Six isolated dry-run cases passed: relative link chain, dangling target, cycle, unreadable file, literal substring and relative config directory |
| `bash -n install.sh` | 0 | Shell syntax valid |
| `bash scripts/check-secrets.sh --worktree` | 0 | check-secrets: clean |
| `python3` (log, tracked-file and staging checks) | 0 | No harness FAIL lines; only install.sh and the two required docs changed; frozen tracked files and staging unchanged |
| `git diff --check` | 0 | No whitespace errors |

Read-only static sanity audit: data flow PASS, edge/error handling PASS,
security/isolation PASS, consistency PASS, missing pieces PASS. No concrete
defects found; details are in sanity.json. Integrity results are in
integrity.json. These tests and static checks do not establish live model
quality or actual Linux isolation on this macOS host.

No existing test or frozen file was edited or manually skipped. No live
provider commands, provider fallback, blocked reproduction, new worktree,
Git-control edit, staging, commit or pass-flag change was performed. Full
regressions and broad review remain pending for the PR, including earlier
additional failures recorded above. The outer harness owns the commit gate,
feature flags, staging and commits; HF-05 is ready for that handoff.
