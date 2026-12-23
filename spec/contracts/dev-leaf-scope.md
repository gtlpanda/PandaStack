# Editing scope in /dev (D143)

The approved plan supplies a nonempty list of literal repo-relative files
for each component, including tests. The implementer gets that list on
every attempt. Acceptance rework and nested verify, review and QA fixes
get the union across the entire plan, including completed components and
the knowledge map only when listed. Findings and touched lists grant no
permissions. Zero maxFixRounds disables QA fixes only. Build retries and
acceptance rework have separate limits.

Claude /dev supplies the absolute installed scopeCheck path. Its checker
transcribes each snapshot and verify command. Native /dev uses dev-host
to read the workflow's first-line allowedFiles header after the known
role prefix and run the helper directly. Standalone QA and generic graph
host invocations do not provide this /dev guarantee.

Checker errors retain their node diagnostics even when snapshot fails.
An active snapshot replays its token for an identical ordered file list
until verdict publication. This assumes a single writer.
Snapshot failure blocks dispatch. Verify compares against the pre-call
worktree using the initial index and frozen repository ignore rules.
One exception covers caches such as .pytest_cache. If a directory was
absent at snapshot and its own regular .gitignore contains a line exactly
`*`, verify lists the directory under ignored without walking it. Other
new rules and edits to existing ignore files cannot hide changes.
Ignored boundaries are opaque except for required paths beneath them.
Exit 1 fails the step and records violations. Exit 2 or a malformed reply
escalates. No acceptance or commit follows failure. Resolve retained edits
before resuming because the next snapshot would include them.

Native failure summaries give violation and ignored counts, up to 50
violation paths (1024 UTF-16 units each) and a truncation flag. The proof
keeps the complete report.
Native replay validates returned writer results against per-call evidence
bound to the workflow prompt and completion. A provider failure with drift
is recorded with the scope failure and escalates. A clean usage-limit pause
retains normal retry behavior. An uncertain call may leave a scope lock.
Reconcile the call and inspect the worktree before following the manual
recovery directions. Finish existing runs before upgrading workflow pins.

This is a cooperative, single-writer check of net changes. It cannot
attribute concurrent edits, prevent writes or guarantee faithful Claude
transcription. Read-only roles do not start snapshots. Keep the independent
final verification and touched-file checks.

Every test file the component edits belongs in files. A path in tests
must also appear in files. Strip pytest :: selectors before checking.
The gate uses syntax only. A path needs a slash, a final filename with
an extension and no whitespace. Other entries, including n/a in any case,
are descriptions. Scope verification still checks actual edits. Gitlinks are opaque
and compared by checked-out HEAD. Other nested repositories are opaque
and compared by presence. Run /dev inside them for internal changes.
Snapshots above 50,000 non-ignored entries or 256 MiB of file content
are refused. Ignore untracked build output in .gitignore or reduce the worktree.
