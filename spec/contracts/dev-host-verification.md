# Native Codex /dev host verification (D141)

Only dev-native.mjs starts dev-host.mjs. CP-02e admission and CP-02f generic
CLI dispatch stay in effect elsewhere, including standalone QA. The adapter
checks the executing installation, canonical Git top, run directory, dev
offering and dev-build root. Only checker calls in that root or its immediate
harness-repair child use the host after selection, prompt limits and reservation.
Codex model calls keep their sandbox, endpoint and D139 environment.

The installed host prepends `{"verification":"host"}` to implementer and fixer
instructions. Writers then run focused red/green tests, disclose failures and
report NOT_RUN for the full suite. The CP-03d command and unrelated-failure
stop apply by default, including Claude. Task text and writer claims have no
authority over dispatch. Final session /verify and touched-file checks remain
mandatory.

## Trust and evidence

Use a separately provisioned, trusted kit outside leaf-writable locations.
The adapter checks the executable verifier files against the pins in
host-verify.mjs before use. Review pin changes alongside any helper update.
This detects drift, without making the installation immutable or protecting
against concurrent writes. Test candidate verifier edits separately.

The host invokes /bin/bash with the installed verify.sh and canonical top,
closed stdin, private temporary HOME and TMPDIR, a fresh VERIFY_EVIDENCE_DIR
and a filtered host PATH. The host disables npm update notifications to
keep intermittent upgrade banners out of failure logs.
The filter skips empty, relative, missing and
non-directory entries, plus project directories including symlinks resolving
into the project. Only canonical external tool directories remain. This
prevents an in-repo tool from being selected through these PATH entries.
With no usable directories verification stops before launch.
Use a dedicated credential-free account. Uncommitted project code
runs in place with account access to disk, processes and network before review.
Use an isolated VM for untrusted work. Hunt isolation is unchanged.

HOME and TMPDIR are private 0700 siblings under a fresh
`.pandastack-dev-scratch-*` directory in the canonical OS account home.
Tools that refuse temporary paths inside Git metadata can run even when
the invocation and retained evidence live under .git. The account home
must be owned by the user, protected from group and other writes, and
outside the checkout and kit. Git ancestry (a .git entry at or above the
home, or a .git path component) refuses verification with checkpoint code
HOST_ACCOUNT_HOME_HAS_GIT_ANCESTRY. Both the account home and run directory
must be outside /tmp, /private/tmp and the host temp root. There is no
fallback. The host removes scratch after each check and attempts to leave
a sibling .warning naming any leftover directory.

Each stream has a 1 MiB limit. The timeout is the smaller of 20 minutes and
the remaining graph budget less one second. Cancellation targets only the
owned child. Prompt exit with a descendant holding stderr open and descendant
cleanup remain unproven. On timeout or overflow, closure within 500 ms
fails the checker (HOST_VERIFY_FAILED) and escalates. Otherwise the host
discards the pipes and reports uncertain cleanup. Dispatch stays held
for reconciliation. Neither path supplies a repairable project failure.
Launch errors, invalid evidence or inconsistent results fail the leaf and
escalate. No fallback or infrastructure repair retry runs.

Pass requires complete verified logs and child references, matching summary
rows, a test step, clean exits and final PASS with exit zero. Ordinary failing
steps with final FAIL and exit one drive the existing retry and QA logic.
For a complete project step, exits 1 through 255 are ordinary failures
except 126 (cannot execute) and 127 (command missing), which escalate.
This includes a complete exit 125 and the step’s own 128 + signal status.
The same rules apply inside subprojects. A missing tool reported only in
the child summary also escalates, even when the parent step exits 1.
Incomplete capture, host cancellation, timeout and overflow never qualify.
A repo with no detected stack runs zero steps and has no failed command
for a writer to repair. It intentionally escalates as HOST_VERIFY_FAILED.
This differs from an explicit lint-only failure after checks ran.

The checker wire carries recognized commands, redacted subproject paths and
normalized error fingerprints. Each private dev-evidence-* directory stays
under its invocation for diagnosis and is removed with that run. Replay
reads the per-call JSON record and does not need the raw logs.

Real repeat runs keep the same failure key and distinguish changed failures
for the tested Node spec and TAP fixtures, npm, pnpm and Bun wrapping
node --test, Go test, gofmt, go vet, Terraform fmt and validate. TFLint
is untested because its plugin did not initialize here. pytest and ruff
were unavailable. Other output may change the key between runs. Even if
every key changes, harness-repair permits at most MAX_FIX_ROUNDS (default
3) fixer rounds and escalates if verification still fails at the cap.

The run directory holds host-verification.json and per-call verify-nr-*.json
references. The receipt retains the selected model for runtime compatibility
with a host-verify invocation identifier and null usage. No checker is billed.
Exact invocation replay checks the recorded origin and result without rerunning
tests. Proof files are created exclusively. A duplicate write would fail
and escalate. Completed checker calls replay from the store, and interrupted
calls remain held for reconciliation. Replay describes historical work only.
Missing legacy provenance requires a fresh invocation. Ordinary resume
creates a new invocation and checks again.

For writer scope and replay evidence see [D143](dev-leaf-scope.md).
