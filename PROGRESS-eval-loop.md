# Evaluation-loop autobuild progress

Supervisor setup: prior prototype retained; 17 focused groups pass. Synthetic
calibration and one fixed historical replay are development evidence only.
Current batch freezes new acceptance before implementation, reuses a pinned
680e990 host source snapshot, and preserves prior full gate definitions.

No feature is marked complete before independent host verification.

## BLOCKER — prebuild gate (2026-12-04)

Pinned host `autobuild check --skip-browser` exited 1 before any native builder
session. Workflow, Hunt export/namespace, Codex parity, and security-audit groups
failed. Prior gate definitions and assertions are unchanged. Corrected active
priority declarations: three checks pass. Existing eval prototypes: 17 checks pass.
The ordinary source-reader suite passes 8/8 with TMPDIR=/dev/shm; default /tmp
has negative inode identities on this runtime. This focused result does not clear
the full security-audit gate. Umask 022 resolves the CI file-mode fixture failure.
Inherited CODEX_HOME must be removed only from isolated fixture test processes.
Process cleanup/descendant failures remain unresolved. Do not retry restricted
nested-capture or filesystem-race reproductions. No gate waiver, passing feature
flag, provider validation, completed implementation, or PR readiness is claimed.
Full logs and corpus research are preserved outside tracked source under
/workspace/pandastack-local/autobuild-evals/ on this machine; they are not guaranteed
in a fresh checkout. Doctor exits 2 (degraded): configuration checks pass but
provider execution/control support remain unknown. Resume requires resolving the
prebuild gate within the existing execution restrictions.

## Prebuild blocker resolved (2026-12-05)

The user explicitly authorized full-gate retries and the frozen namespace helper
portability amendment before application. The helper falls back to proc stat PPIDs
when task/<pid>/children is absent, retains process-birth checks, and leaves all
cleanup assertions unchanged. Namespace acceptance: 6/6 pass, exit 0.
Pinned host check --skip-browser through the external gate-test.sh environment:
all 14 test groups plus CI parity configuration pass, exit 0 (prebuild-final.log).
The wrapper supplies same-filesystem /tmp with valid inode ancestry, umask 022,
fixture-only Codex environment isolation, and tini child reaping. All helpers
remain outside source. Existing CI parity warnings remain informational.
This supersedes the prebuild blocker above; it does not mark EV features complete,
validate live model controls, or establish final branch review/PR readiness.

## EV-01 — versioned trial records (2026-12-05)

Implemented `scripts/evals/records.mjs`: exact required schema, seven explicit
outcomes, acceptance/check consistency, unique check IDs, dense arrays, bounded
identifiers/index, nullable finite metrics and revision/digest syntax validation.
Invalid creation throws `INVALID_TRIAL`; valid creation detaches nested data and
preserves unknown measurements. Added six workflow-harness implementation test
groups in `tests/eval-records.test.mjs`; recorded the bounded scope in DECISIONS.md.
Existing mock runner, historical replay, frozen files and prior gates are unchanged.

Verification commands (from repository root; Node v25.9.0 on macOS):

```sh
node --test acceptance/eval-loop/ev-01-records.test.mjs
```

Before implementation: exit 1, 0/3 passed, all failed with `ERR_MODULE_NOT_FOUND`
for `scripts/evals/records.mjs` (logs/evidence/ev-01/acceptance-before.log).
After implementation: exit 0, 3/3 passed (acceptance-after.log in that directory).

```sh
node --input-type=module -e 'await import("./tests/eval-records.test.mjs"); await import("./tests/eval-runner.test.mjs"); await import("./tests/eval-replay.test.mjs"); await import("./tests/eval-replay-tmpdir.test.mjs"); const { summary } = await import("./scripts/workflow-harness.mjs"); const result = summary(); console.log(JSON.stringify(result)); process.exitCode = result.fail ? 1 : 0'
```

Exit 0: 25 passed, 0 failed, 0 skipped (logs/evidence/ev-01/focused.log).
This includes six new record groups and 19 unchanged calibration/replay groups;
the harness failure count explicitly controls the process exit.

```sh
bash scripts/check-secrets.sh --worktree
git diff --check
```

Both exit 0; secret scan prints `check-secrets: clean`, whitespace check is silent.
Logs: logs/evidence/ev-01/secrets.log and diff-check.log. Verification output is
gitignored evidence, not committed artifacts.

```sh
node --input-type=module -e 'import { readFileSync } from "node:fs"; import { execFileSync } from "node:child_process"; const config = JSON.parse(readFileSync("autobuild.json", "utf8")); const changed = [...new Set([...execFileSync("git", ["diff", "--name-only", "HEAD", "-z"], { encoding: "utf8" }).split("\0"), ...execFileSync("git", ["ls-files", "--others", "--exclude-standard", "-z"], { encoding: "utf8" }).split("\0")])].filter(Boolean); const violations = changed.filter(file => !config.writable.includes(file) && (config.frozen.some(path => file === path || file.startsWith(path + "/")) || file.endsWith("/SKILL.md") || file.endsWith("/verify.sh"))); console.log(JSON.stringify({ changed, frozenViolations: violations })); process.exitCode = violations.length ? 1 : 0'
```

Exit 0: the four changed paths are the implementation, its tests, DECISIONS.md
and this progress file; frozenViolations is empty (frozen-check.log). The initially
clean worktree and this HEAD comparison support frozen-source preservation; the
host still owns its independent integrity/Git-control checks.

Local static sanity review: data flow PASS (validation precedes schema copy);
edge/error handling PASS (required nullable fields, malformed nested values,
newline/length boundaries and invalid numeric evidence covered); security PASS
within this pure JSON-record scope (no I/O/provider execution or input-value
logging); consistency PASS (seven outcomes and unchanged nulls); scope PASS
(only EV-01 implementation/tests and progress/decision notes). This is builder
review, not independent review or proof of a security boundary.

Limitations: Node 24 execution remains unverified here; host runtime validation,
commit gate rerun, full regressions and broad review remain pending. No live
provider calls, fallback, builder-launched model review, or blocked reproductions
were run. Mock calibration and the single existing historical replay do not prove
model quality, digest authenticity, a 20-task historical corpus or secure heldout
evaluation. EV-02/EV-03 are unimplemented in this session. Staging, commits and
feature pass flags remain exclusively with the outer host.
