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
