# Phase 1 decisions

- HF-05 (2026-12-05): Follow the selected harness-fixes contract and keep the
  product change confined to install.sh. Run frozen acceptance before editing:
  the six warning cases fail and the ten remaining cases pass. Add the Claude
  check after the link loop, guarded by backend, skipped bughunt and dry-run
  state. Resolve relative and chained settings symlinks with shell utilities,
  detecting cycles without Node; inspect the effective file with a literal
  substring check. Missing or unreadable files warn. Print the pinned warning
  and literal hook JSON on stderr without writing the person's settings or
  changing merge/Codex behavior. Keep supplemental path probes and all logs in
  logs/evidence/hf-05; preserve every existing test and frozen file. The mandated
  read-only Explore sanity review used gpt-6.1-sol on this working copy and
  found no concrete defects; it is static review, not a live hunt or benchmark.
  The Codex override leaves pass flags, staging, commits and the commit gate to
  the outer harness. Full regressions and broad review remain pending for PR.

- HF-04 revalidation (2026-12-05): This session inherited the uncommitted
  HF-04 implementation, boundary tests and earlier progress entry at HEAD
  bbebe9d. Run frozen acceptance before any edits: 14 pass, 0 fail, with the
  real-isolation case skipped by the product probe. Preserve the implementation
  and existing tests rather than manufacture a new failing baseline. Re-run all
  explicitly required regressions and the five existing boundary cases; retain
  fresh logs under logs/evidence/hf-04-revalidation. The explicit delegation
  instruction permits a read-only gpt-6.1-sol sanity audit in this working copy;
  it is static review, not a live hunt or model-quality evaluation. This session
  changes only the required decision/progress documentation. Preserve the known
  macOS manual-review limit and leave feature flags, staging and commits to the
  outer harness. Full regressions and broad review remain pending for the PR.

- HF-04 (2026-12-05): Follow the host-selected harness-fixes contract rather
  than historical feature selections. Match each acceptance entry to its intake
  flip, then read its feature and runner only from merge-base Git blobs. Import
  the frozen shellWords helper; reject shell syntax and unsafe test paths before
  checking isolation. Export the head only after isolation succeeds, refuse
  symlinked or missing tests, and preserve the original test bytes. Extract the
  existing reproduction capture body into captureRun without changing its
  behavior or result fields, and reuse it for acceptance. Verify that extraction
  against HEAD with a text comparison allowing only the local name substitution
  and moving arm/sha to the caller. Acceptance also rejects incomplete capture
  without an established timeout; output text cannot establish a verdict.
  Save each acceptance verdict immediately, preserving entry keys and the
  existing correction count and final RECHECK line. Do not write finding JSON
  for acceptance. Keep all production changes in evidence.mjs and add only a
  new boundary-test file. Use local static sanity review under the restriction
  on builder-launched model sessions; no additional provider session, blocked
  reproduction or isolation fallback is needed. Evidence lives in
  logs/evidence/hf-04. The outer harness owns pass flags, staging, commits and
  the commit gate; full regressions and broad review remain pending for the PR.

- HF-03 (2026-12-05): Follow the host-selected harness-fixes contract in this
  checkout, superseding historical feature selections. Settle only a returning,
  correctly identified hunter's not_covered entries containing the literal
  acceptance path with the contracted character boundaries. Search successive
  occurrences without treating filename characters as regular expressions;
  count each coverage entry once. Preserve the original coverage shape when
  nothing settles. Coverage settlement alone is not a passing acceptance test:
  completed saves reset each flip to null verdict/reason, stopped saves retain
  earlier acceptance, and dispositions require PASS for every recorded flip.
  FAIL joins actionable findings; ERROR and missing verdicts require review.
  Keep validation outside the shared findings block and leave shared workflow
  helpers byte-identical. Change exactly the workflow SHA-256 in the catalog.
  Add a new boundary-test file without editing existing tests. Test-first proof
  and QA receipts live under logs/evidence/hf-03. Local static sanity review
  follows the existing builder-session restriction on launched model sessions;
  no live provider, fallback, isolation change or blocked reproduction is needed.
  The Codex backend override leaves pass flags, staging, commits and the commit
  gate to the outer harness. Full regressions and broad review remain pending.

- HF-01 (2026-12-05): The current host-selected harness-fixes request supersedes
  the historical eval-loop selection for this session. Keep the change to the
  hunt graph section and its single catalog SHA-256 pin. Escalate immediately
  when all dispatched hunter results are falsy, or when impact is falsy and no
  lens is dispatched, before any merge or downstream verification. Read the
  first matching string error from ledger.history; an empty string still counts
  as a recorded error. Error text affects only the install hint, never the
  escalation decision. Early returns preserve the initialized prior findings
  and result arrays. Keep shared helpers byte-identical and preserve partial
  hunter success, wrong-token handling, isolation and review-gate behavior.
  Use the frozen acceptance test as the red/green proof; no tests are edited.
  Run the requested checks and contract-focused regressions with captured logs
  under logs/evidence/hf-01. Local static sanity review replaces the generic
  Explore instruction under the builder-launched model-session restriction.
  No plan mode, questions, new worktrees or unrelated documentation changes.
  The outer harness owns pass flags, staging, commits and remaining PR gates.

- EV-03 (2026-12-05): Wrap the unchanged fixed historical replay once per trial;
  allow only before/partial/reference, with deterministic scenario-case-index IDs.
  Unexpected replay exceptions retain the scheduled trial as environment_error
  with unknown measurements. Import validates digest, exact suite shape, complete
  schedule, canonical identities and pinned nonnull revisions, without replaying
  source or treating hashes as authentication. CLI repetition strings use canonical
  decimal 1..10. Read bounded UTF-8 JSON through a non-symlink regular-file
  descriptor; create outputs exclusively and never create parents. Preserve
  partial output on write failure for evidence; retry needs a fresh filename.
  Add only EV-03 implementation/tests, usage docs and progress/decision notes.
  No model subagent: batch restrictions supersede the generic Explore instruction.
  No plan mode, questions, worktree or unrelated documentation churn. The host
  alone owns pass flags, staging, commits, full gates and independent review.

- EV-02 (2026-12-05): Implement only pure paired comparison over EV-01 records.
  Validate both arms and policy before pairing; sort tuple keys before aggregation
  so input ordering cannot change floating-point sums or reasons. Preserve null
  measurements and evaluate quality, evidence sufficiency, then efficiency in
  that order. Reject unrepresentable numeric aggregates/ratios with
  INVALID_COMPARISON rather than serialize Infinity or rounded token counts.
  Add focused workflow-harness tests and run unchanged calibration/replay tests.
  Keep the existing runner/replay and frozen inputs untouched. Local static
  sanity review replaces the generic Explore instruction because this batch
  forbids builder-launched model sessions; independent review remains pending.
  No questions, plan mode, worktrees, extra model sessions or unrelated doc
  churn. Record commands and limitations in PROGRESS-eval-loop.md; the outer
  host alone owns pass flags, staging, commits and full gates.

- EV-01 (2026-12-05): Add a pure versioned historical-mock record validator and
  detached schema copy only; keep existing calibration/replay implementations
  unchanged and leave suite mapping/comparison to EV-02/EV-03. Required nullable
  fields remain required; unknown measurements stay null. Reject malformed
  evidence before copying. Use focused workflow-harness tests and frozen EV-01
  acceptance. The builder performs local static sanity review, not a new model
  session: the active batch prohibits builder-launched model sessions. Leave
  staging, commits, pass flags, full gates and independent review to the host.

- D106 (SR-01a): Correct only static source/context root identity separation in
  the existing reader. Retain lexical and static type/mode checks, request bigint
  lstat metadata, validate every ancestor identity, and compare each root only
  against the opposite chain. Shared parents remain legal. Prepare serial
  workflow-harness tests before code using synchronous directory-metadata
  substitution on tiny owned fixtures. The host-selected four acceptance cases
  are reviewed ordinary/pure fixtures; no real alias, replacement, target code,
  provider or blocked reproduction is exercised. Record evidence in this log and
  PROGRESS-security-audit.md; leave frozen files, full gates, flags, staging,
  commits and independent final review to the external host.

- D107 (SR-01a evidence): Initial unchanged acceptance was 1 pass/3 failures;
  new implementation checks were 1 pass/4 failures. After the correction all
  four selected cases, eight unchanged SR-01 cases and 29 focused harness checks
  pass (five new identity checks plus 24 reader/snapshot regressions). Exact
  bigint comparisons include zero device and adjacent values above Number
  precision; invalid identity fields refuse on roots and ordinary ancestors.
  Local static review passes data flow, edge/error handling, security,
  consistency and scope completeness. The requested Explore subagent returned
  Unknown model gpt-6.1-sol; no fallback or independent review claim. Metadata
  substitution proves predicates only, not actual Windows/DrvFS aliases,
  filesystem identity reliability, replacement safety or hostile containment.

- D93 (SA-02a1): Correct only journal read identity binding and pre-materialization
  admission. Compare the full canonical current identity inside the read
  transaction; validate all stored variable-width field lengths and their safe
  aggregate before fetching bodies, retaining exact logical accounting afterward.
  Add separate workflow-harness tests with small owned inert fixtures; do not
  edit baseline tests or build a large database. Selected acceptance is authorized
  by the host-selected feature despite prospective wording in the frozen contract.
  No provider/target execution, blocked reproduction, flags or Git writes. Keep
  mandatory independent static review with source hashes for the outer host;
  the requested gpt-6.1-sol model is not in this session's available model list,
  so no substitute agent/model is authorized.

- D1: Node 24 ESM and filesystem primitives; no new dependency/service for a local run registry.
- D2: Git per-worktree default store; explicit PANDASTACK_RUNS_DIR for shared storage. Avoid changing user home state during tests.
- D3: Immutable run/event records; atomic publication and idempotency, with AsyncLocalStorage parent context.
- D4: Doctor scopes claims to PandaStack-managed configuration. Unknown capability stays unknown; no paid probes.
- D5: Baseline runner 18eabde206c5041e098102b939877c8e4c99fb85 remains outside candidate checkout. Candidate edits cannot modify host gates.
- D6: Codex backend, current mapped defaults, medium main reasoning, concurrency 8; maxIterations 12, noProgressLimit 2, 30-minute session timeout. Usage-limit waits capped at 1 hour; no dollar-budget claim for Codex. Initial run limited to one iteration.
- D7: No PR publication, merge or production deployment in this phase build. Final branch bughunt remains enabled.
- D8: Native hunt leaf tracking is explicitly deferred; Phase 1 captures root loops and builder/review provider sessions. This avoids misreporting partial coverage.
- D9 (P1-01): Implement only the pure record contract in this iteration. Strict validators reject unknown fields; construction sanitizes settings first. Invalid known settings throw safe INVALID_RECORD errors. Reuse the existing test discovery without changing frozen gates. The model regex mirrors the frozen agent-config module because it has no exported model validator.
- D10 (P1-01): Accept explicit UTC ISO timestamps with optional fractional seconds and reject normalized invalid calendar dates. Validators return safe problems even for throwing accessors. Leave feature flags, commits, roadmap completion, and live evidence to the supervisor.
- D11 (P1-02): Store immutable JSON in runs/<id>.json and events/<runId>/<id>.json. Publish fully written and fsynced private temporary files with exclusive hard links, then sync the containing directory. This provides cross-process arbitration without locks or JSONL appends; ordinary failures clean up temporary files, and readers ignore abandoned .tmp-* files.
- D12 (P1-02): Validate before accessing the filesystem, reject symlinked path components and open committed files with O_NOFOLLOW, and report corrupt committed data even when filters would exclude it. Replay compares validated content independently of object property order. Storage failures use bounded stable error codes without raw exception text. Use existing workflow-harness test discovery; leave commits, passes flags, full gates, and phase completion to the external host.
- D13 (P1-03): Extract model precedence/provenance into resolveManagedModels in the existing runner config module, used by both loadConfig and doctor. Reuse central validation, model mapping, and read-only generated rendering. Reject malformed known settings; report unrecognized project Claude effort as unknown instead of inheriting session environment values.
- D14 (P1-03): Default capability probing resolves the managed executable/PATH and invokes only --version with a timeout/output bound and minimal environment. Version cannot establish controls, so default capability results remain unknown. Injected probes are trusted test/integration evidence (including discovery for bare binary names); explicit binary paths still require local availability. Project files cannot supply capability evidence. Full gates, flags, commits, and live readiness remain the host's responsibility.
- D15 (P1-04): Wrap existing execution functions without changing their control flow. AsyncLocalStorage isolates parent IDs; failed or conflicting tracking clears context for that invocation. Fresh UUIDs prevent restart overwrite. Tracking uses bounded read-only Git commands and safe warnings; runner errors and codes remain authoritative.
- D16 (P1-04): Capture managed builder/review sessions only; omit availability probes and native hunt leaves. Resolved autobuild settings use runtime provenance when merging has erased their original source. Build-app snapshots its effective model flag. Existing copyKit copies core/graphs/scripts already, and normal workflow discovery includes new focused tests. Host owns full gates, flags, commits, and live evidence.

- D19 (supervisor): Add P1-05 post-review defensive acceptance without changing existing tests. The native hunt reproduction was blocked by the provider cybersecurity safeguard; do not retry it or switch providers. Use normal-operation invariant tests for directory descriptors and sync coverage, then rescan the corrected code.
- D20 (supervisor): Review-side bare autobuild resolved to a different installed checkout and hung in sandboxed hook tests; stopped only that redundant process tree. Custom review prompt retains two-pass review but leaves full gates to the pinned host.

- D21 (P1-05): Extract the existing managed config merge/validation into `resolveManagedConfig`, called by both `loadConfig` and doctor. Doctor supplies the selected backend and central config while preserving settings provenance and safe diagnostics. No separate timeout/hooks/budget validation copy or launcher behavior change.
- D22 (P1-05): On Linux/WSL, retain O_DIRECTORY|O_NOFOLLOW descriptors from the filesystem root through the target directory, verify procfs descriptor resolution before mutation, and use `/proc/self/fd` anchors for record I/O, enumeration, publication and cleanup. Fail closed without this mechanism. Sync traversed parents on writes (including previously created directories), sync publication on both creation and replay, and close retained descriptors on success/failure. Validate via ordinary operations and injected I/O failures only; no prohibited race reproduction or physical power-loss claim. Host owns flags, commits, full gates and final phase evidence.

## P1-06: independently confirmed final-review defects

Freeze selected-installation and close-error regressions before another bounded autobuild session. The native hunt proposed configuration repair remains unlanded after an inconclusive suite comparison; do not override its result. Fix both confirmed behaviors through the ordinary external host gates and repeat branch review.

- D23 (P1-06): Separate static managed defaults from the public lazy DEFAULTS getters. Explicit central configuration supplies all central-owned defaults without evaluating source-installation getters; default launcher reads and override precedence remain intact. Test missing/invalid source configuration using copied modules in a temporary installation.
- D24 (P1-06): Clear ownership of the temporary descriptor before close, since close may release it and still report EIO. Always attempt anchored temporary-file removal independently of descriptor cleanup. Cover run/event publication and write-error cleanup with ordinary fault injection; no filesystem-race reproduction. Leave flags, commits, full gates and final completion to the external host.

## P1-07: doctor execution trust and review depth
Default read-only inspection will perform no provider execution; trusted injected evidence remains explicit. Regressions use a subprocess spy, not an exploit. Raise this bounded follow-up run to high effort to support complete changed-file review after medium-effort native hunters repeatedly left historical-file coverage partial. No gate or coverage requirement is weakened. Phase 2 remains prepared, not launched.

- D25 (P1-07): Remove default provider execution entirely, preserving managed binary/PATH resolution and executable availability checks. Default reports keep version null and all controls unknown, explicitly stating that execution was not performed. This supersedes D14's default version command; earlier live version outputs reflect prior behavior. Explicit trusted callbacks retain their existing context, normalization, safe errors, and explicit-path availability checks.
- D26 (P1-07): Verify both providers, binary selection sources, PATH sources, unavailable/nonexecutable selections, injected evidence, and CLI output through in-process subprocess spies and inert temporary executable files. Use the existing workflow harness and automatic test discovery. Run only P1-07 acceptance and focused doctor implementation tests; leave full gates, commits, pass flags, live evidence, and phase completion to the external host.

## P1-08 follow-up and review input completeness

The supervisor stopped run 20261110T084044Z after repeated isolated repair suite failures caused by the known export environment. Owned processes and exact dead-owner locks were cleared; retained repairs and evidence were preserved. No repair was treated as verified. The three confirmed edge defects now have frozen ordinary regression tests in a normal autobuild batch; all full gates and a fresh native hunt remain mandatory.

For the next hunt, an external CLI forwarding helper supplies complete committed historical and downstream source files to hunter stdin, avoiding tool-output truncation of retro.md. It preserves real CLI execution, source lens instructions, schemas and host evidence checks; it does not edit the ledger or waive coverage. Other provider roles are forwarded unchanged. Helper: /tmp/pandastack-review-full-source-codex.py.

- D27 (P1-08): Validate the selected backend binary in the shared managed resolver after environment precedence, and have doctor consume that resolved selection. Explicit falsy project binaries are invalid; a truthy valid environment override can replace them. Validate selected model identifiers before Codex mapping, preserving model override precedence and null observational settings. No new dependency or provider execution.
- D28 (P1-08): Separate filesystem reading from JSON parsing so operational read errors reach safe IO_ERROR normalization while malformed JSON, invalid schema and mismatched identity remain CORRUPT. Exercise ordinary injected EIO/EACCES, descriptor cleanup and recovery; retain existing publication and missing-record semantics. Run only P1-08 acceptance and focused implementation tests. The outer host owns staging, commits, pass flags, full gates and final phase evidence, overriding the generic mark-passed/commit procedure.

## P1-09 launch parity follow-up

P1-08 host feature/review gates passed; all42 existing acceptance checks and candidate selftest passed. Fresh native hunt supplied complete historical sources to all six lenses, which returned covered statuses. It confirmed shadowed-model validation and lost CLI model context in Claude hooks. Native F1 reproduced; F2 reproduction failed without its marker (evidence ERROR), so only the separate ordinary fake-Claude proof is execution evidence for F2. An independent nonexecuting doctor check also found relative PATH depended on inspector cwd.

Supervisor stopped the exact owned host88830/process descendants before repeating the known isolated repair export failures. Unlanded work and ledger evidence are retained. No hunt pass or repair verification is claimed. P1-09 freezes a comprehensive selected-model matrix, actual fake-provider hook/gate checks and relative PATH checks; it retains every prior test and full gate. The input-only full-source helper remains enabled for the fresh final hunt.

- D29 (P1-09): Remove only doctor's raw model prevalidation; the shared managed resolver continues selecting and validating effective model identifiers and Codex mappings. Retain object/override allowlists and non-model validation. Resolve home-expanded PATH prefixes against the target repository before checking existence; preserve explicit PATH overrides and default nonexecution.
- D30 (P1-09): Carry the resolved Claude main model as AUTOBUILD_MODEL in both the child process environment and injected session settings. Existing hook and mark-passed reloads then use managed precedence without new config exceptions or guard bypasses. Do not mutate the parent environment, alter hook authorization, or change the frozen contract. Local acceptance hook fixtures fail at spawnSync git with EPERM before provider execution; leave actual fake-provider hook/gate verification and all full gates to the outer host. No retries to escape the sandbox, staging, commits, pass flags or roadmap completion.

## P1-09 frozen fixture correction before acceptance

Stopped owned host44216 before acceptance because the fake-Claude success fixture used maxIterations1 while expecting normal completion exit0; the established loop observes completion on the next iteration (cap exit7 at one). Changed only that fixture cap to2, preserving every model, hook, guard, gate, flag and commit assertion. This is an explicit test setup correction, not a product-semantic change. Initial failure assertions occurred before the exit-code assertion and independently reproduce the defects. The uncommitted builder implementation is retained for normal resumed host verification.

- D31 (P1-09 resumed validation): Retain the existing implementation and loop exit semantics. The supervisor's frozen fixture correction is already present; do not modify acceptance or add a product workaround for its former iteration cap. Run the selected acceptance once and focused implementation tests; report local git-spawn EPERM setup failures without retrying or bypassing the sandbox. Leave end-to-end hook confirmation, full gates, flags and commits to the host.

## P1-10 doctor search parity

P1-09 feature gate passed and committed970953b7; all65 acceptance checks passed. Two fresh concurrent disposable Codex projects on that revision passed, yielding4records/8events with exact runner revision, parentage and overlap. Final review identified empty pathPrepend becoming repository-root search in doctor while launcher omits it. A broader ordinary inert-file matrix also exposed lexical normalization of static symlink/.. paths versus actual kernel traversal. Freeze58 cases for both backends; do not alter launcher behavior or execute a provider.

Stopped exact owned host52614 during the post-review full gate to address the already-reported defect before another hunt. That interrupted gate is not a pass; feature gates and live evidence remain valid for their recorded revision. Retain review notes and rerun all mandatory gates and a fresh hunt after this fix.

- D32 (P1-10): Doctor consumes the shared resolver's expanded env.pathPrepend, omits empty entries before repository anchoring, and preserves inherited versus explicit PATH empty-component semantics. Anchor relative paths by concatenation, leaving symlink/parent traversal to the filesystem for prefixes, PATH candidates and explicit binaries. Keep managed launcher behavior unchanged; no provider execution or filesystem-race reproduction.
- D33 (P1-10): Verify with inert temporary files for both providers from target and unrelated cwd, comparing presence against loadConfig/buildEnv and direct filesystem access. Add workflow-harness tests through existing CI discovery. Only selected acceptance and focused implementation tests run locally; the outer host retains staging, commits, flags, full gates and final phase evidence.
- D34 (P1-10 resumed gate repair): The secret scanner flags the literal synthetic `fixture-token` in the existing launch-parity implementation test. Add the scanner's documented line-local `allow-secret` annotation explaining that it is never used for authentication. Preserve the fixture value, assertions and frozen scanner; retain the existing P1-10 implementation and focused tests. Full gates and completion remain host-owned.

## P1-11 PATH serialization supplement

P1-10 full feature gates passed and committed68ff68a5 after the documented synthetic-fixture scanner annotation; all123 acceptance tests passed. Final review identified relative prefixes gaining an extra PATH delimiter when the target repository name contains a colon. Independent inert-file reproduction confirmed6 failing cases in a56-case matrix with50 compatibility passes. Separate rooted existence checks from serialized PATH bytes; preserve actual delimiter behavior and launcher execution.

Stopped exact owned host43274 during post-review gates to address this confirmed defect. That interrupted gate is not a pass. Retain prior evidence, freeze this supplement, and require all ordinary gates and fresh final native hunt after implementation.

- D35 (P1-11): Preserve expanded prefix bytes when composing doctor's PATH; anchor only existence checks and post-split search candidates to the target repository. Actual PATH colons remain delimiters, while explicit binary paths retain literal colons. Keep launcher behavior and default nonexecution unchanged.
- D36 (P1-11): Extend the existing workflow-harness PATH fixture for colon and whitespace roots with inert files and actual loadConfig/buildEnv comparisons from target and unrelated cwd. Run only P1-11 acceptance and focused implementation tests. Leave frozen inputs, staging, commits, pass flags, full gates, live evidence and phase completion to the external host.

## P1-12 accepted child launch context

P1-11 full feature and final-review gates passed; fresh native hunt at75fcf6c covered all six lenses. Five returned no findings; contract review confirmed lost Claude backend selection. Native evidence reproduced F1 (head fails with marker, baseline passes). Stopped exact owned host44432 at Repair before repeating known isolated export suite failures; retained native evidence and unlanded work. No final hunt pass is claimed.

Independent fake-Claude tests exercised actual guard/stop-gate/mark-passed and reproduced the same child-merge boundary for backend, subagent/probe models and selected binary, including valid/invalid/legacy/empty shadows. Freeze15 cases (3 controls pass,12 expected failures) for the entire selected context rather than another single-field fix. Preserve existing authorization and auth handling. The synthetic auth sentinel uses an EXAMPLE marker; no real credentials are recorded.

- D37 (P1-12): Share a five-field sessionConfigEnv mapping between Claude child process extras and injected settings. Pin accepted backend, main/subagent/probe models and selected provider binary after project environment merging. Preserve ordinary environment/auth behavior and existing guard/gate authority. Keep partial sessionSettings callers compatible with their Claude default; actual launches still require shared config validation.
- D38 (P1-12): Add workflow-harness regressions for both hook modes, valid/invalid/legacy/empty/combined shadows, independent invocation contexts, parent immutability, synthetic auth preservation, invalid parent rejection and partial settings compatibility. Selected acceptance fails at fixture setup with spawnSync git EPERM in this sandbox; do not retry or bypass it. Host owns actual fake-provider hook confirmation, full gates, staging, commits, feature flags and final completion.

## P1-13 tracking placement

Managed observation must not create worktree content before clean checks or staging. Reject selected stores inside target/runner working trees (including ignored paths), preserving only trusted Git pandastack-runs namespaces and external stores. Resolve placement read-only before any mkdir; direct store API remains unchanged. This bounded compatibility rule avoids changing ignore/staging/clean-check behavior.

- D39 (P1-13): Validate placement in the shared managed tracking wrapper before
  constructing the store. Resolve complete Git working-tree roots, falling back
  to canonical supplied directories only for an identified non-Git directory.
  Resolve the candidate's existing ancestor read-only after the store's lexical
  path normalization. Trust only the canonical Git metadata owner plus literal
  pandastack-runs namespace; preserve the original no-follow store path. Refusal
  uses the existing one-warning/null-context path and never chooses another store.
- D40 (P1-13): Preserve frozen tests even where old in-project tracking fixtures
  conflict with the new placement contract. Report that incompatibility to the
  host; do not special-case tests or weaken the placement rule. Run selected
  acceptance once, then exclude the five runner-entry cases that reported EPERM
  while verifying the fix. Add workflow-harness implementation tests and document
  placement. The external host owns full gates, frozen-input disposition, commits,
  pass flags, live evidence and final completion.
- D41 (P1-13 resumed validation): Retain the existing placement implementation
  and focused tests after the supervisor's frozen fixture correction. The corrected
  external tracking fixture passes locally without a product workaround. Run the
  selected acceptance once and the two focused implementation files; do not retry
  runner-entry spawn EPERM failures or run full gates. Leave frozen inputs,
  staging, commits, pass flags and final completion to the outer host.

## P1-14 Git discovery correctness

Final review found path trim changed meaningful bytes and broad not-a-repository matching accepted broken Git pointers. Freeze exact pathname-output parsing and genuine-absence classification before changing implementation. Retain caller Git environment/launcher semantics, linked/separate metadata, non-Git external storage and the prior placement guard.

- D42 (P1-14): Separate raw Git output, pathname parsing and revision-token
  parsing. Path queries require and remove exactly one final LF; revisions alone
  retain trim(). On failed discovery, require the existing non-repository error,
  no explicit discovery controls, and absence of every ancestor .git entry via
  lstat before allowing non-Git fallback. Read errors remain indeterminate.
  Successful discovery stays authoritative; caller environment is unchanged.
- D43 (P1-14): Preserve the ancestry requirement despite this sandbox's existing
  /tmp/.git directory. A read-only diagnostic observed Git exit 128 and lstat
  finding that ancestor before tracking disabled recording. Do not remove or
  bypass ambient metadata, weaken fixtures, or relax the contract to pass local
  non-Git controls. Report targeted failures for host validation in a genuinely
  metadata-free temporary ancestry. Host owns full gates, commits, feature flags
  and final phase evidence.

- D44 (P1-14 diagnostic follow-up): Require status 128 and the complete ordinary
  Git absence diagnostic, including its terminating LF, before inspecting absent
  ancestry. Reject unrecognized/localized/additional diagnostics conservatively;
  do not change caller locale or Git configuration. Successful discovery remains
  authoritative and valid GIT_CONFIG_GLOBAL remains supported. Test actual
  malformed config filenames, including a full diagnostic with newline, with an
  ancestry-boundary observer so ambient metadata cannot mask misclassification.
  Retain the sandbox's /tmp/.git and report non-Git control failures to the host;
  do not alter frozen fixtures, pass flags, staging or commits.

## P2-01 decision record boundaries

- D45 (P2-01): Implement only the selected record API as a pure validation and
  snapshot boundary. Require every contracted field, exact nested shapes, dense
  bounded arrays and own enumerable data properties. Reject accessors and unknown
  properties rather than invoking serialization hooks or capturing ambient data.
  Return detached nested objects; freezing is not required by the contract.
- D46 (P2-01): Require normalized absolute repository paths without filesystem
  lookups. The caller supplies the canonical filesystem identity; historical
  records remain readable when repositories no longer exist. Validate UTC calendar
  timestamps and compare normalized fractional seconds without millisecond loss.
  Approval scopes require the same revision and exactly approve/reject options;
  record construction grants no execution authority.
- D47 (P2-01): Keep the host-selected scope and later explicit host-ownership
  instructions authoritative over the generic mark-passed/commit/Stop-hook text.
  Run selected acceptance and focused implementation/compatibility checks only;
  preserve frozen inputs and leave staging, pass flags, commits and full gates to
  the external host. Record evidence in PROGRESS.md rather than unrelated task,
  retrospective or changelog files.

## P2-02 durable queue boundaries

- D48 (P2-02): Implement only the selected synchronous queue API using native
  SQLite, BEGIN IMMEDIATE mutations, read transactions, a five-second busy
  timeout and synchronous=EXTRA rollback journaling. Persist the random namespace
  and schema in the same initialization transaction. Reuse an interrupted empty
  file initializer, but refuse nonempty unknown databases, schema changes and
  unsupported journal modes. Validate full stored snapshots and state invariants
  before use; never silently reset storage. Actor remains attribution, and scoped
  authorize() bookkeeping never establishes authenticated human consent.
- D49 (P2-02): Support Linux/WSL local POSIX storage with verified retained procfs
  directory descriptors and no symlinks during traversal. Relative paths resolve
  from the caller's cwd; lexical dot components normalize before traversal.
  Shared parent directories are permitted; require a current-user-owned 0700
  leaf and 0600 regular, single-link database/sidecar files. Reject unsafe existing
  files without chmod or truncation. Exclusive database creation and directory
  fsync protect publication; connections own descriptor cleanup. SQLite may
  canonicalize its filename internally, so this is explicitly a trusted same-OS-
  user boundary, not a hostile concurrent replacement guarantee. No shell locks,
  shell commands, remote services, provider calls or fallback are introduced.
- D50 (P2-02): Export existing pure record shape/text/timestamp helpers for queue
  command validation, preserving precise fractional UTC ordering. Require an
  identifier match to consume the entire string: JavaScript's dollar anchor can
  otherwise accept a final newline. Add a queue-boundary regression for that
  grammar edge and rerun the unchanged P2-01 acceptance and implementation tests.
- D51 (P2-02): The selected acceptance's two process-concurrency cases could not
  obtain JSON from child stdout locally. An inert Node print-only child also
  returned status0 with empty stdout/stderr. Do not bypass or retry that process
  boundary. Add independent worker-isolate SQLite contention coverage and retain
  the frozen process acceptance for the external host. Fix the new test's initial
  inherited --input-type module mismatch with an ESM data-URL worker. Keep full
  gates, flags, staging, commits and final completion host-owned; record bounded
  evidence in PROGRESS.md only.

## P2-03 CLI and waiting boundaries

- D52 (P2-03): Poll the existing transactional deliver() operation, retrying only
  NOT_READY. Snapshot recipient fields before waiting; preserve queue checks for
  identity, revision, cancellation and expiry on every poll. Use monotonic elapsed
  time, abortable sleeps, integer poll intervals 1..2147483647ms and timeouts
  0..2147483647ms. Timeout zero permits one immediate delivery attempt. Timers do
  not preempt synchronous SQLite operations, which retain their bounded busy
  timeout. Delivery does not acknowledge or establish action authority; consumers
  still need durable checkpoints/idempotent effects for answer application.
- D53 (P2-03): Add a lazy decision CLI branch to preserve doctor behavior. Parse
  exact per-command flags and decimal timeout before opening storage; load input
  only as JSON data, emit JSON results/errors, close owned connections on every
  handled exit and redact file/parser/queue diagnostics. No provider or managed
  integration is introduced. Keep full gates, flags and Git mutations host-owned.
- D54 (P2-03): Both real-process CLI acceptance cases failed on empty child output.
  A separate inert spawnSync diagnostic returned EPERM with empty stdout/stderr,
  independently confirming a local process boundary limitation. Do not bypass or
  retry it. In-process CLI tests cover shared native state and safe errors but do
  not replace frozen process acceptance; leave that validation to the host.

## P2-04 managed gate and host observations

- D55 (P2-04): Keep decisions configuration validation pure and shared with the
  managed resolver/default doctor. Require the complete exact object, normalized
  absolute store path, safe logical/feature/request IDs, unique nonempty IDs and
  integer timeout 0..2147483647ms per request. Validate target feature existence
  before managed execution; inspection never opens a queue or launches a provider.
- D56 (P2-04): Gate only the selected incomplete target feature. Hash the ordered
  canonical-repo/logical-run/feature/request/revision tuple for deterministic
  delivery identity; preserve fresh Phase 1 invocation and child IDs. Refuse
  approvals before delivery/ack. Check HEAD before ack and at each provider's
  actual spawn boundary, rechecking earlier receipts for expiry after later waits.
  Keep committed feature checkpoints and do not put decision context in config,
  reviews, probes or later builders. Encode selected question/answer JSON as
  explicitly untrusted data with escaped delimiter characters; omit actor/evidence.
- D57 (P2-04): Use typed v2 wait spans with detached events, monotonic durations,
  terminal replay and safe observer errors. Sink/input/clock failures mark coverage
  incomplete but cannot change queue outcomes or provider errors. Queue failures
  stop with exit 14; abort during waiting returns 130. Native delivery, transport
  receipts and complete trace closure remain P2-05/P2-06 work, not claims here.
- D58 (P2-04): The selected baseline acceptance run failed nine process cases at
  fixture setup with spawnSync git EPERM; two pure observation cases initially
  failed because the module was absent. Do not retry or bypass the denied process
  boundary. Validate pure observations and real in-process queue/config behavior;
  any synthetic process tests are explicitly mocked, not live evidence. Preserve
  frozen inputs and leave full gates, feature flags, commits and completion to
  the pinned external host.

- D59 (P2-04 gate-feedback retry): Reproduced the reported reference-check failure
  before editing. Spell the documented shared parent directory as `/tmp/` so it
  is unambiguously a path rather than a slash command. Preserve the frozen checker
  and inherited implementation/tests. Reuse focused P2-04 implementation coverage
  and the two process-free acceptance cases; do not retry the previously denied
  process cases or run full gates. No new implementation/test files are needed
  for this documentation correction; explicitly scan all six inherited untracked
  source/test files before returning to the host.

- D60 (P2-04 fixture-closure retry): Retain the existing implementation and tests
  after the host's reviewed frozen fixture amendment. Verify the amended
  run-followup groups together with focused P2-04 and compatibility checks;
  no additional implementation change is justified by passing focused evidence.
  Do not edit the frozen fixture, retry previously denied process acceptance,
  or run full gates. Explicitly scan the six untracked source/test files as well
  as tracked files. Leave pass flags, staging, commits and final review to the host.

- D61 (P2-04 second fixture-closure retry): Retain implementation and tests after
  the host's second reviewed dependency-copy amendment. Verify the amended
  Phase 1 acceptance file directly plus focused integration/compatibility checks
  and the two process-free P2-04 acceptance cases. The initial Phase 1 invocation
  with --test-isolation=none produced no test output and was interrupted; its
  cause is unverified. The bounded direct invocation passes both assertions.
  No additional code change is justified by these results. Preserve frozen
  inputs and leave process-based P2-04 acceptance, full gates and Git mutations
  to the host; scan tracked files and all six untracked source/test files.

- D62 (P2-05): Implement only the selected owned Codex active-turn adapter. Keep
  the existing SQLite schema and public snapshots/states; add an optional,
  strictly validated internal codexDispatch snapshot field. Reserve its random
  dispatch identity and exact target in the existing write transaction before
  any RPC. Commit only the matching turn receipt and queue ack together after
  checking current live state. Existing snapshots need no migration.
- D63 (P2-05): Persist inflight as both the reservation and uncertainty marker.
  No retry, reset, session discovery, provider launch or fallback is exposed.
  Only an identical acknowledged native target replays without sending; an
  ordinary ack is not a native receipt, and ordinary ack cannot clear inflight
  state. Suppress raw RPC errors/metadata; all post-dispatch uncertainty requires
  manual reconciliation. Target/recipient copies remain detached across await.
- D64 (P2-05 validation): Prepare workflow-harness tests before implementation.
  The first post-implementation acceptance run passed five cases and failed
  both process cases (rejected child results and empty JSON). Do not weaken or
  retry those cases; host retains process acceptance. Add independent worker
  connection/interruption checks as focused implementation coverage, explicitly
  distinct from separate-process and live-provider evidence. Preserve all frozen
  inputs, pass flags, staging and commits; later backend instructions override
  the generic mark-passed/commit/Stop-hook procedure.

- D65 (P2-06): Retain v2 wait observations and add detached context receipts and
  idempotent trace closure. Inventory intended events before calling the sink,
  including failed emissions. Bind receipts to received spans and exact launch
  replay identity; close uses the initial outer revision. Close every ordinary
  runLoop exit in the outer tracking scope, including opt-out, preflight failure
  and completed-feature skips. Missing closure is unknown coverage, never zero.
- D66 (P2-06): Use a small shared host transport observer, installed only for
  targeted context, inside each provider's nested tracking scope. Capture child
  run ID and fresh launch ID there. Claude requires the spawn event; Codex also
  requires successful stdin end completion. Known failed spawn has no receipt;
  lost/error writes are incomplete. Observation callbacks cannot replace provider
  results. Preserve all existing arguments, auth, cancellation and timeout logic.
  Native steer delivery remains separate from managed launch accounting.
- D67 (P2-06 validation): Prepare new workflow-harness tests before implementation.
  Use the four process-free frozen acceptance cases and synthetic launch-boundary
  checks, with real local queue/run stores. Do not retry previously sandbox-denied
  process acceptance or launch providers. Expanded focused checks verify actual
  child/parent IDs, multiple answers per launch, usage probes/retries, failed
  spawns, unknown writes and sink failures. Outer host retains separate-process
  acceptance, full gates, live demonstrations, pass flags, commits and review.

- D68 (P2-07): Preserve existing trace schemas and terminal identity. Publication
  failure degrades both the trace and any cached closure; close replay stays
  detached and never emits again. Use one default-output error listener per
  stream and per-write callbacks to account for asynchronous failure without
  uncaught stream errors, raw diagnostics, output replay or decision mutations.
- D69 (P2-07): At the owning CLI's ordinary completion, wait for pending
  observation callbacks for at most 1000ms before the existing forced exit.
  Failure/deadline marks pending traces incomplete while retaining the original
  workflow result and existing owned-process cleanup. A returned snapshot cannot
  attest to later asynchronous publication. Keep MANUAL_HANDOFF in the decision
  CLI's safe allowlist; native uncertainty remains durable and prohibits ack or
  automatic resend. Lazy SQLite loading remains outside this selected feature.
- D70 (P2-07 validation): Keep full gates, frozen inputs, feature flags and Git
  mutations host-owned. Selected acceptance passed three in-process cases but
  its two owning-autobuild fixtures failed at spawnSync git EPERM, the ack CLI
  failed at spawnSync Node EPERM, and the real-pipe fixture reached its IPC
  deadline. Do not retry or bypass these process boundaries. Use real in-process
  Writable streams for delayed/backpressured/failing output tests and real local
  queue reopen with synthetic native transport for ack refusal. This does not
  establish actual subprocess acceptance or live-provider delivery.

- D71 (P2-07 retry): Retain the existing implementation and seven new harness
  groups after the supervisor's recorded installer fixture correction. This
  session's selected acceptance and focused compatibility checks found no defect
  requiring source changes. Do not alter the frozen installer fixture or retry
  previously blocked subprocess boundaries; external host owns full gates and
  actual CLI/pipe acceptance. Record fresh focused evidence without promoting
  inherited host results to this session's validation.

- D72 (P2-08): Defer both queue and routing imports until after structural
  configuration validation and the disabled/completed/unassigned gate return.
  Routing also reaches SQLite through queue-storage, so deferring only the queue
  would leave inspection eager. Keep the existing gate signature and all owning
  queue/HEAD/acknowledgment/context behavior. Missing SQLite rejects enabled work
  before storage or observations; no fallback, permission grant or provider call.
- D73 (P2-08 validation): Prepare workflow-harness tests before implementation.
  Use fresh worker module caches with a narrow node:sqlite resolution hook for
  inspection, skip/invalid-config boundaries and real queue positive control.
  Imported CLI main help is supplementary library coverage, not actual process
  acceptance. All seven frozen P2-08 cases failed at spawnSync Node EPERM; do not
  retry, bypass or waive them. This is Node 24 unavailable-builtin simulation,
  not older-runtime validation. External host retains full gates, feature flags,
  Git mutations and completion under the final backend-specific instructions.

- D74 (P2-09): Follow the selected installed-verifier contract's minimal repair:
  compare canonical filesystem paths in a nonthrowing retention CLI entry guard.
  Missing/unresolvable argv remains an inert import; retain public exports and
  the existing main/catch behavior. Do not expand into capture internals, other
  review findings or P2-10. Prepare worker-based harness regressions before code;
  workers exercise actual module dispatch without step/relay or child processes.
- D75 (P2-09 validation): The post-change selected acceptance passes both actual
  installed task/evidence cases (exit 7 and exit 0). Its import/refusal case still
  fails at the import marker assertion: empty stdout instead of IMPORT_ONLY,
  also observed before the change. Cause is unestablished; do not waive it or
  claim full acceptance. Worker import/dispatch checks pass separately. External
  host retains the remaining acceptance result, full gates, flags and commits.

- D76 (P2-10): Encode the source object directory as one C-quoted Git alternate
  list element. Escape quotes, backslashes and control characters with three-digit
  octal escapes; preserve ordinary Unicode and remove only rev-parse's terminating
  newline. Retain private export creation, literal blob restoration, repacking,
  temporary alternate removal and cleanup. Scope is only createSuiteExport path
  handling; no other hunt finding or blocked nested-process reproduction.
- D77 (P2-10 validation): Selected acceptance failed all four cases at fixture
  initialization with spawnSync git EPERM, before calling createSuiteExport. Do
  not retry or bypass that boundary. Prepare new workflow-harness tests before
  implementation using a synthetic Git process boundary and actual owned export
  directory/file operations. These checks establish arguments, bytes/modes and
  cleanup under the synthetic responses, not real Git decoding or self-contained
  object retention. External host retains actual Git acceptance, full gates,
  feature flags, commits and final review under the backend-specific instructions.

- D78 (P2-11): Use the reserved capture-owner.sh helper for both retention
  adapters. Each new outer capture allocates its own private scope; the helper
  remains outside its one waiting-anchor group and captures signal identities
  locally. Only the payload inherits VERIFY_CAPTURE_SCOPE_DIR. A present hint
  must validate or refuse125; joined launches never detach. Keep output-budget
  sessions independent of process ownership. The exact pure parser/predicate
  lives in scope-record.mjs; Bash implements the same record and lineage checks
  without Node. Bound FIFO requests and grant/release reads, retain the first
  incomplete result before signalling, and require empty observed membership,
  settled output and an anchor join before publishing root completion.
- D79 (P2-11 validation): Follow the final backend instructions: no feature flags,
  staging or commits; external host owns full gates and promotion. Run only the
  reviewed six pure plus one ordinary nested-success acceptance and focused
  harness checks. Use inert records, filesystem fixtures, synthetic kernel/spawn
  observations and pure Bash rules for additional cases. Do not execute or
  translate the rejected negative reproduction. Real ordinary Node-path success
  is distinct from no-Node source/parity checks and untested cancellation,
  overflow, lost-owner, orphan or escape behavior. Internal read-only review does
  not replace the supervisor's independent source review before promotion.

- D80 (P2-11 gate correction): Limit this follow-up to the supervisor's three
  packaging/lint blockers. Make capture-owner.sh executable, identify the sibling
  source to ShellCheck using SCRIPTDIR, and document CO_SCOPE_ID as a sourced
  parser output with a statement-local SC2034 directive. Preserve its value and
  all runtime ownership behavior. Add executable-access coverage and assert the
  exposed scope ID in the existing pure parser test. Keep frozen gates/scanner
  rules unchanged; only selected acceptance and focused checks run here.

- D81 (P2-12): Treat the explicit host selection as activation of the frozen
  four-control-read correction. Use Bash's empty delimiter so an observed NUL
  completes a read, and test nonempty partial data even when read fails. Clear
  message immediately before each decision read. Preserve time/character bounds,
  reasons, root-local signal authority, grant ordering and both postfailure
  drains. Add static call-site regression checks before changing implementation;
  the frozen acceptance owns finite-stdin behavioral evidence.
- D82 (P2-12 validation limits): The selected acceptance failed before primitive
  execution with spawnSync /bin/bash EPERM. Do not retry or reroute that check;
  leave primitive validation to the host. No owner/lifecycle or blocked scenario
  is executed or claimed. The required Explore audit was requested with the
  user's exact gpt-6.1-sol model, but the tool rejected that unavailable model.
  No alternate model/provider was used; local static review is not an independent
  audit. Preserve these outstanding evidence limits for host review. Backend
  instructions leave flags, staging, commits and full gates to the host.

- D83 (P2-13): Apply only the host-selected literal evidence-parent correction.
  Feed retained log and child-manifest contents to sha256sum through quoted stdin
  redirections, avoiding filename escaping in checksum output. Keep existing
  parsing, fail branches, relative references, bytes, permissions and owner
  ordering. No other capture or later-feature changes. Backend instructions leave
  feature flags, staging, commits and full gates with the external host.
- D84 (P2-13 evidence): The two approved normal-success acceptance cases ran
  before and after the repair: ordinary/backslash results changed from 1/1 to
  2/0. This does not relabel native F3 ERROR or prove blocked negative scenarios.
  New inert finalize implementation tests hit spawnSync /bin/bash EPERM before
  behavior; leave those checks intact for the host without retry or rerouting.
  Separate their static digest binding check so it can run without subprocesses.
  The required Explore audit request failed with Unknown model gpt-6.1-sol;
  do not substitute a model/provider. Local static review is not independent
  review; the host retains that outstanding audit and the full gates.

- D85 (P2-14): Implement only fixed capture-directory preparation and armCapture
  wiring. Validate the trusted absolute state before writes; attempt each fixed
  child mkdir once, adopt only EEXIST after real-directory/ancestry validation,
  and harden only the validated logs root. Keep evidence-parent mode unchanged,
  invocation's private-root/ownership checks and exclusive output opens intact.
  Preserve literal absolute paths and the caller's stateDir in the return value.
- D86 (P2-14 evidence): Run only the authorized five sequential helper acceptance
  cases and focused implementation checks. Additional checks cover malformed,
  missing/file state, literal paths and static call-site binding; none exercises
  capture, concurrency or a blocked reproduction. Required independent Explore
  audit could not start: requested gpt-6.1-sol was rejected as an unknown model.
  No fallback; local static review does not replace independent host review of
  wiring, EEXIST-only handling and authority. Native F3 ERROR and refused F4
  evidence limits remain unchanged. Host owns full gates, flags and commits.

- D87 (SA-01): Implement only the host-selected snapshot permission prerequisite.
  Inspect actual lstat mode bits after export and before prior discovery or any
  run publication. Keep budget refusal and init-owned cleanup unchanged. Use
  read-only traversal with relative, deterministic diagnostics; reject symlinks
  and special entries without reading their contents. Add workflow-harness tests
  before implementation, including synthetic I/O failures without a public
  injected filesystem authority. No target execution or blocked reproduction.
  Follow the final backend instructions: host owns flags, staging, commits and
  full gates. Permission-bit evidence does not establish denied writes, ACLs,
  hostile same-user containment or native tool restrictions.
- D88 (SA-01 evidence): Keep the mounted acceptance failure explicit: its owned
  mkdtemp returned EROFS before inspection. Do not substitute a Linux parent,
  skip it, or claim mounted-filesystem proof. The standard node --test invocation
  exposed only a file-level failure; direct execution of the unchanged acceptance
  file ran all six cases and reported five passes and that one failure. A focused
  legacy profile test returned two passes and one missing-metadata failure; a
  diagnostic of its CLI fixture returned status 0 with empty stdout/stderr, with
  cause unknown. Separate that from ten passing direct implementation cases.
  The requested Explore model gpt-6.1-sol was unavailable; no fallback was used.
  Local review does not replace independent host review or the remaining gates.

- D89 (SA-01b): Limit this session to static root-path validation in the existing
  snapshot inspector. Reject explicit dot components before any filesystem call,
  then lstat ancestors in order before inspecting the root or enumerating its
  subtree. Preserve init gating, mode checks and diagnostic vocabulary. Add
  workflow-harness tests first, using inert temporary fixtures and synchronous
  test-only observation/fault injection; no concurrent replacement or target
  execution. Run selected acceptance and focused regression checks only. The
  outer host retains full gates, flags, staging, commits and independent review.
- D90 (SA-01b evidence): Selected acceptance moved from 1 pass/2 failures to
  3 passes; new implementation checks moved from 2 passes/3 failures to 5 passes.
  The combined focused run passes all 15 checks, including existing inspector
  and init tests. These are static inert-path and test-only observation results,
  not concurrent replacement or containment proof. The required Explore audit
  request failed with `Unknown model gpt-6.1-sol`; no alternate model/provider
  was used. Local review does not replace the outer host's independent review.
- D91 (SA-02a): Implement only the audit-local durable dispatch journal, with
  private descriptor-anchored storage, exclusive retained ownership, per-row
  SQLite transactions and conservative uncertainty. Prepare implementation tests
  before code; keep existing metadata, schemas, validators and frozen checks
  unchanged. No scheduler/provider/report integration or abnormal-process lock
  takeover. Use canonical full-input equality and reserve pending control-state
  capacity. The outer host owns flags, staging, commits, full gates and review.
- D92 (SA-02a evidence): Keep the frozen acceptance failure explicit: the
  ordinary init fixture returns an empty run directory and all fourteen cases
  fail before journal assertions with ENOENT opening run-metadata.json. A separate
  ordinary child diagnostic reports spawnSync /usr/bin/node EPERM (status 0,
  empty stdout/stderr); do not bypass the execution restriction or alter fixtures.
  Focused in-process tests use owned inert metadata accepted by loadRun and are
  not substitutes for actual-init acceptance. The required Explore request failed
  with Unknown model gpt-6.1-sol; no fallback. Local review found and corrected
  pending-state capacity reservation, partial lease-write cleanup and unsafe
  persisted integer classification. Independent review/full gates remain external.

- D94 (SA-02a1 evidence): All 32 focused journal checks pass; the three frozen
  selected acceptance cases fail in fixture setup with ENOENT opening
  run-metadata.json, before journal assertions. Preserve that limitation and
  leave actual-init acceptance to the host. The independent review request
  returned Unknown model gpt-6.1-sol; no fallback. Record stable source hashes
  and local static aggregate-admission tracing without claiming independent
  review or runtime overflow proof. No large database or blocked reproduction.
- D95 (NR-01): Implement only the pure shared schema adapter and new focused
  workflow-harness tests. Use descriptor-checked detached JSON with incremental
  UTF8 byte accounting before semantic validation; reject Proxies before any
  reflection. Validate the entire original schema before considering values,
  and transport through a fixed JSON-string envelope without schema conversion.
  Keep graph schemas, hunt converter, vendors, validators and frozen inputs
  unchanged. No runtime/provider/filesystem integration or target execution.
  The outer host owns full gates, flags, staging, commits and final review.
- D96 (NR-01 evidence): The selected fifteen pure acceptance cases and eight
  added workflow-harness cases pass. Both were red before implementation because
  the required module was absent. The mandatory Explore request returned
  `Unknown model gpt-6.1-sol`; do not substitute another model/provider or claim
  independent review. Local static review supplements pure schema tests only;
  native runtime enforcement, provider capability and overall parity remain
  unproven and outside this slice. Keep all prior blocked evidence limits.
- D97 (SA-02b): Implement only partial context, deterministic Markdown, immutable
  generations and freshness reads in audit-report.mjs. Extract existing pure
  owner validation without changing its rules; bind only the seven contracted
  artifacts and the owning journal snapshot. Reject unavailable authority for
  freshness, preserve terminal receipts on output failure, and never read target
  source or unbound history. Add in-process workflow-harness tests first; run
  selected acceptance and focused regressions only. Native callback admission
  gating remains a later required integration. The external host owns full
  gates, flags, staging, commits and final review; no broader roadmap work.
- D98 (SA-02b evidence): The final focused in-process run passes 63 checks
  (18 new partial-report, 32 journal, 13 Markdown). Selected acceptance reaches
  fixture setup but fails all eleven cases with empty run directories, before
  partial-report assertions. The attempted existing final-report/profile run
  reports 46 passes and 59 failures, including explicit validator subprocess
  EPERM and empty-init-output failures. Do not change fixtures or bypass process
  restrictions; host validation is outstanding. The required Explore request
  failed with `Unknown model gpt-6.1-sol`; no fallback. A stage-state.json left
  in the checkout by the failed empty-directory fixture was inspected and
  removed; it was absent at session start. Local static review is not independent
  host review, native dispatch gating, concurrency or containment evidence.
- D99 (NR-02): Implement only the pinned registry and shared callback executor.
  Use the existing NR-01 finite JSON boundary and original six graph templates;
  add implementation tests before code. Keep leaf permits separate from nested
  workflow evaluation, and latch fatal uncertainty outside graph catches. Bound
  checkpoint awaits and provider joining without claiming storage rollback or
  process isolation. Fake ports only; no production journal adapter, provider,
  installer, target execution or graph rewrite. Record session evidence here and
  in PROGRESS-security-audit.md rather than unrelated roadmap/retro files. The
  outer harness owns all gates, flags, staging, commits and independent review.
- D100 (NR-02 evidence): Nineteen selected acceptance cases, fifteen NR-01
  acceptance regressions, and 24 focused implementation/schema checks pass.
  The wider selected graph regression run reports 197 passes and 25 failures:
  four dev run-script subprocess checks see empty output; 21 audit recon checks
  cannot open run-metadata.json after fixture initialization. A separate ordinary
  Node --version subprocess probe reports EPERM despite status 0; no process
  restriction bypass or frozen-fixture change was attempted. Remove the failed
  fixture's incidental root recon-facts.json after inspecting its inert contents.
  Red/green implementation checks caught unsafe thrown-error code access,
  exact-limit replay wrapper accounting, and post-close uncertainty dispatch.
  The required Explore request returned Unknown model gpt-6.1-sol; no fallback.
  Local review and fake-port tests do not replace independent host review,
  production journal integration, real provider capability or full gates.
- D101 (SA-02c): Implement only the host-selected C1 journal controls, despite
  the contract's retained proposal heading. Preserve exact legacy schemas and
  behavior; upgrade only an empty journal through explicit initControl under
  its existing lease. Keep control/history validation and capacity arithmetic in
  a helper of the existing owner, not a second scheduler. Use actual owning
  report reads outside transactions, with synchronous bound-identity/CAS checks.
  Bind only maximum/currentGrant into versioned partial reports, excluding live
  control bookkeeping. Prepare in-process implementation tests before code;
  reserve settlement history and result capacity at admission. No C2 runtime,
  target execution, provider, blocked reproduction, or frozen-file changes.
  Record session evidence here and in PROGRESS-security-audit.md; external host
  retains full gates, flags, staging, commits and final review.
- D102 (SA-02c evidence): Nineteen new implementation checks and 63 unchanged
  focused journal/report/Markdown checks pass (82/0). The selected nine-case
  acceptance fails during setup with INVALID_JOURNAL_INPUT; an unmodified
  newInit probe returns runDir="". An ordinary Node --version subprocess probe
  independently reports EPERM despite status 0. Preserve the fixture and
  execution restrictions; the external host must rerun acceptance. A new
  budget-read fault check first failed, then passed after refusing the context
  instead of exposing a legacy-shaped null budget. The required Explore request
  returned Unknown model gpt-6.1-sol; no model/provider fallback. Local static
  review is not independent host review. Capacity arithmetic, synchronous
  callbacks and injected local SQLite faults do not prove C2 runtime draining,
  verification reserves, crash-lock takeover or hostile filesystem containment.
- D103 (SA-02c compatibility): A final red/green check caught expanded identity
  validation affecting v1 settlement/cancellation. Keep their original stored
  binding semantics; require current identity for opted-in controls and every
  new control API, including legacy getControl. The corrected focused run is
  82/0 (19 new checks). No frozen baseline was changed.
- D104 (SR-01): Implement only the host-selected source-reader library, treating
  the selected contract as authoritative despite its retained proposal heading.
  Reuse upstream relative-path validation and journal-data finite canonical JSON;
  keep snapshot creation/protection, vendors and validators unchanged. Capture
  detached manifest data, check static ancestor chains and hash each complete
  addressed file through bounded chunks before releasing bounded raw pages or
  literal matches. Context lookup uses only issued IDs. Tests use inert local
  files, sequential changes and synchronous I/O observations, never target code,
  providers or blocked race/capture reproductions. Record decisions and evidence
  here and in PROGRESS-security-audit.md; external host owns full gates, flags,
  staging, commits and final review. No broader roadmap or unrelated docs edits.
- D105 (SR-01 evidence): All eight unchanged selected acceptance cases and 24
  focused workflow-harness checks pass (12 new reader and 12 existing snapshot
  checks). The initial runs failed eight and twelve cases respectively because
  the reader module was absent. Whole-file read observations use a 180000-byte
  inert file and at most 65536-byte chunks; same-size tail changes refuse both
  page and search delivery. Manifest bounds use pure data, not large target
  exports. Local static review passes the five CLAUDE.md sanity categories.
  The required Explore request returned Unknown model gpt-6.1-sol; no fallback
  or independent review claim. Static protections and inert sequential tests do
  not prove Git provenance, context sanitization, provider confinement, concurrent
  replacement protection or any previously blocked scenario. All such limits
  and the external host's final review/full gates remain in force.
- D108 (SA-05a): Treat the host-selected partition contract and its exact
  executable-projection amendment as authoritative despite retained proposal
  wording. Implement only pure planning/reconciliation and optional graph
  context. Preserve legacy clipping, schemas, validators and scheduling. Reuse
  finite canonical JSON validation; measure actual workflow serialization through
  the trusted host callback. Prepare harness tests before implementation, including
  linked prior ownership, tampered bindings and malformed context refusal. Record
  evidence here and in PROGRESS-security-audit.md; leave gates, flags, staging,
  commits and final review to the external host. No target/provider execution or
  blocked reproduction; no unrelated roadmap or documentation changes.
- D109 (SA-05a evidence): Selected acceptance is 5/0; final focused harness is
  37/0 (14 new implementation checks, 17 legacy graph checks, six profile checks).
  The exact 122-unit fixture measures 712332 bytes unpartitioned; greedy parts
  are 77 units/495051 bytes and 45 units/322443 bytes, global 87671 bytes.
  Red/green checks caught resolution of only one of several prior records with
  the same fingerprint, and incomplete global context reaching dispatch; both
  now refuse premature completion/dispatch. The wider focused regression run
  remains 50/28: 25 missing run-metadata.json setup failures and three empty CLI
  output failures. An ordinary Node --version subprocess probe reports EPERM
  with status 0; do not bypass restrictions or change frozen fixtures. Removed
  only the inspected incidental root stage-state.json created during that run.
  Required Explore request returned Unknown model gpt-6.1-sol; no fallback.
  Local review is not independent host review. Full-evidence adapter, durable
  manifests/receipts, reader wiring, reserve policy, real provider evidence and
  full gates remain later host-owned work; all blocked evidence limits persist.

- D110 (SA-05a size correction): Reduce explanatory comments in the owning
  workflow template, preserving every non-comment line of the incoming SA-05a
  implementation, all prompts, validation and actual serializer measurement.
  Keep the shared verbatim block intact. No stage/input elision, compression,
  alternate template, limit change or frozen test change. Add a production
  reconInput/literal-serializer harness regression: red 65952 bytes; green
  60702 bytes against the unchanged strict 61000 bound. Selected acceptance
  passes 5/0 and owning checks pass 38/0. Existing audit-stage/security-audit-flow
  checks remain 12/49 in this sandbox; no waiver or full-gate pass is claimed.
  Preserve complete output in /tmp/sa05a-final-baseline.log for host review.

- D111 (OC-01): Implement only offline catalog validation/loading, static offering
  discovery and conservative preflight projection in native-runtime. Reuse NR-01
  inert finite JSON copying and existing settings validation; keep resolver,
  installer, schemas, vendors and frozen inventory/acceptance unchanged. Prepare
  workflow-harness tests first. The fixed spec/offering-capabilities.json is not
  present and spec is frozen: implement its explicit-root loader and test supplied
  inert manifests without adding or synthesizing a production manifest. Catalog
  fixture membership/hashes remain the host-owned inventory authority. Source
  reads require canonical containment, including entry files; no runtime probes,
  target execution or blocked reproductions. Record plan/evidence only here and
  in PROGRESS-security-audit.md rather than unrelated documentation. External
  host owns full gates, flags, staging, commits and final review.
- D112 (OC-01 evidence): Eight unchanged selected acceptance cases and 24 focused
  harness checks pass (16 new catalog checks plus eight unchanged NR-01 checks).
  Initial direct acceptance was 0/8 and initial owning harness 0/10 because the
  module was absent. Initial node --test wrapper exited 1 with only a file-level
  'test failed'; running the same unchanged node:test file directly produced
  case-level evidence. Local review retained canonical source identity when
  SKILL.md is missing and made loader close errors safe IO_ERROR diagnostics.
  The loader and projections use separate internal validation and I/O modules
  to keep the four public operations and their trust boundaries reviewable.
  Required Explore request returned Unknown model gpt-6.1-sol; no fallback or
  independent review claim. Local sanity review passes data flow, edge/error
  handling, security, consistency and selected completeness. This is offline
  static evidence only; source membership/bytes do not establish native readiness,
  permission enforcement, authenticated account/payer or race resistance.

- D113 (SA-02d): The selected bridge, owner association and runtime extensions
  already exist in the clean incoming checkout. Review and repair only this
  contract; preserve stage integration and all frozen inputs. Add focused
  workflow-harness regressions for reserve-signal lifetime, inert boundary data,
  controlled drain/fatal precedence and actual journal/report ownership using
  ordinary in-process metadata fixtures. The unchanged nine-case acceptance
  currently fails before bridge construction with INVALID_JOURNAL_INPUT; retain
  that evidence and investigate fixture setup without modifying frozen helpers.
  Run selected acceptance and focused checks only, then unchanged tracked and
  explicit new-file secret scans. Record evidence here and in the priority log;
  no broader documentation, gates, flags, staging, commits or provider work.
- D114 (SA-02d evidence): New reserve-lifetime regression first failed with two
  accessor/Proxy hook calls; the runtime now retains reserve cancellation without
  inspecting unvalidated reply fields, and inert validation remains with the
  leaf owner. Twelve new checks plus 25 existing focused checks pass (37/0),
  and unchanged NR-02 acceptance passes 19/0. Corrected one new test expectation:
  explicit uncertainty may perform its first report refresh after cancellation;
  repeated joins after host refresh preserve both rows and control exactly.
  Selected SA-02d acceptance remains 0/9 with INVALID_JOURNAL_INPUT during setup.
  A direct unchanged newInit probe returns an empty runDir; an ordinary Node
  --version subprocess probe reports status 0 plus EPERM. Do not edit frozen
  fixtures, weaken path validation or bypass the execution restriction. Required
  Explore request failed with Unknown model gpt-6.1-sol; no fallback. Local
  review and in-process actual-owner checks are not independent acceptance.

- D115 (SA-LT01): The clean incoming checkout already implements lifecycle
  feedback, prompt delivery and partition/global bindings. Limit this iteration
  to its boundary review and focused implementation tests. A new regression
  observed a supplied null profile accepted instead of INVALID_INPUT; reject
  present profiles outside the existing PROFILES vocabulary before any row is
  validated, preserving absent-profile compatibility and unitFromInput rules.
  Use inert in-process fixtures and the existing pure unit factory for additional
  evidence. Initial selected acceptance is 4/10; six cases fail with an empty
  fixture runDir. Do not modify frozen fixtures or bypass process restrictions.
  External host retains full gates, feature flags, staging, commits and review.

- D116 (SA-RV01): Follow the explicit host selection despite the selected
  contract's preserved preparation-status heading. Extract only pure historical
  review accounting, validate the entire historical document before crediting
  any passing ID, and retain current truthy passing semantics and the original
  range anchor. Add workflow-harness tests before implementation; run the frozen
  selected acceptance and focused pure tests only. Initial acceptance fails in
  all 21 cases at ordinary fixture Git setup with spawnSync git EPERM; do not
  change fixtures or bypass that execution restriction. Keep documentation here
  and in PROGRESS-security-audit.md. Host owns full gates, flags and commits;
  no target changes, providers, fallback or prohibited reproductions.

- D117 (SA-RF01): Explicit host selection and the frozen acceptance own this
  session despite preserved preparation headings in the contract/fixtures.
  Implement trusted top-level protocol refusal, terminal ordinary-loop handling,
  and one native status owner for immutable repository admission stop, partial
  reports and explicit live-owner saved-evidence adoption. Keep all authority in
  existing branded repository ownership; no new scheduler, clearing, replay or
  fallback. Add focused workflow-harness tests and run only selected acceptance
  and relevant focused tests. Initial integration fixtures fail at spawnSync git
  EPERM; preserve them and record the evidence limit without alternate transport.
  Record plan and results here and in PROGRESS-security-audit.md; full gates,
  flags, staging and commits remain external-host work. No target execution or
  actual incident adoption and no prohibited reproduction is authorized.

- D118 (temporary PR-first delivery): User explicitly authorized changing gates
  to unblock shipping on 2026-11-11. Use opt-in focused commit checks and defer
  full regressions/broad review/hunt to the PR, keeping their status pending.
  Root may implement/test/commit this coordinated repair directly; earlier
  full-gate-before-commit choreography is superseded for this hotfix. No provider
  refusal bypass, blocked reproduction, protected push or merge waiver follows.

- D119 (SA-AR01 launch, 2026-11-11): User chose the Claude backend for SA-AR01,
  branch autobuild/sa-ar01 from main 6efca9b, bughuntBase 6efca9b. Resolved by
  doctor: model opus, subagents sonnet, advisor fable, probe claude-haiku-5-5,
  effort high (central); maxConcurrentSubagents 16 (project). Limits:
  maxIterations 8, noProgressLimit 3 (was 2), PR-first delivery unchanged. Codex
  model ids were removed from autobuild.json so central Claude settings apply.
  Because SPEC.md, AGENTS.md and the priority contract assign flags and commits to
  the external host, the builder prompt delegates exactly `autobuild mark-passed`
  and the feat commit to the Claude session, with the Stop hook rerunning the
  commit checks; the review prompt commits only its chore(review) progress entry.
  First launch uses --max-iterations 1 per ROADMAP delivery step 4; inspect the
  commit, pass flag and stop attempts before a longer run. Pushes, PRs and merges
  stay with the human.
  Dry run 1 (20261111T204207Z, $5.23 est): INCOMPLETE with 20 permission
  denials. This repo had no `allowedTools`, which Codex never needed, so the
  Claude builder (dontAsk) could not edit or run `node --test`. Added the tool
  template's allowlist plus `Bash(node *)` and `Bash(bash scripts/*)`; the guard
  hook and deny rules still block frozen files, push, curl, wget and rm -rf.

- D120 (SA-AR01 build, 2026-11-11, unattended): The `cause`-carrying native
  errors (APPLICATION_RECEIPT_UNCONFIRMED, CLEANUP_UNCONFIRMED) use a small local
  `nativeError` helper in native-stage.mjs. It keeps boundary.mjs's message
  format, and boundary.mjs is outside the contract's allowed files. Only the
  contract's five completed branches are branded. No other post-write Refusal is
  branded, because the contract forbids it. Such a stage stays pending, and
  same-result replay is the recovery. The known final-attempt receipt-failure
  mislabel is recorded as a PROGRESS limit. It is not fixed here because a fix
  needs new durable state that this slice does not select.


- D121 (P2-15/P2-16 flags, 2026-11-11): Both behaviors shipped in b7a6c8c
  ("stream large suite exports and preserve Git object format", merged via the
  security-audit readiness work) without their pass flags. Their frozen tests
  fail on b7a6c8c^ (P2-15 0/2, P2-16 1/3) and pass on main 0bc2604 (2/2, 3/3),
  so the flags were set with `autobuild mark-passed` and no new code. The root
  autobuild.json now targets Phase 2 on the Claude backend (branch
  autobuild/phase2, PROGRESS.md, default state dirs), using the D119 commit-flow
  prompts plus an explicit pointer to AGENTS.md, which Claude does not read on
  its own. Phase 2 completion still needs its dogfood scenario and report
  (ROADMAP Phase 2; docs/dogfood/phase-02.md).

- D122 (priority change, 2026-11-11): The user closed the security-audit and
  full Codex parity priority after the repairs reached 17/17. Codex stays a
  fallback backend for the paths already native (autobuild and bughunt); 44 of
  46 offerings remain uncertified on Codex and are not being ported now. The
  roadmap resumes with Phase 2. AGENTS.md's active-priority section now selects
  features.json, and tests/agents-active-priority.test.mjs keeps that section in
  step with autobuild.json (bughunt F1 on 0278090 found them contradicting).
  SPEC.md carried the same stale section (bughunt F2 on 47851b2); it now matches
  AGENTS.md, and the test checks both files.

- D123 (verify on macOS, 2026-11-16): D78's capture ownership needs Linux (/proc
  for process identity, boot id and group membership; setsid; GNU stat), so every
  /verify step exited 125 on macOS. Off Linux, retention.mjs now runs each step
  directly in its own process group (`captureDirect`): it keeps the private,
  bounded, hashed log, the real exit code, the step and run limits, and stop or
  overflow ending the group, and a step whose leader exited but whose output is
  still held gets 2s, then is stopped; anything still holding it after 4s is
  given up on, incomplete (125), as the owned path does. It records the step as
  `"capture": "direct"`;
  verify.sh prints `capture: direct` above the verdict. It drops the ownership
  proof and the empty-group check before success. Linux runs the owned path
  unchanged (`OWNED_CAPTURE` is `process.platform === 'linux'`, as the D22
  stores use). An inherited VERIFY_CAPTURE_SCOPE_DIR is refused off Linux, since
  nothing there can validate it. retention.sh, the no-Node path, stays Linux-only.
  Not a port: ps start times are coarser than /proc's, and macOS ships Bash 3.2.

- D124 (Phase 2 completion, 2026-11-18): The user accepted Phase 2 on the
  Claude managed-loop dogfood (docs/dogfood/phase-02.md) and waived SPEC's live
  native-Codex delivery demonstration (two owned ephemeral sessions, stale-turn
  rejection, no cross-routing). Under D122 Codex is a fallback backend, so that
  demonstration is deferred, not passed: the P2-05 adapter has in-process test
  coverage only (D64) plus the pre-implementation primitive spike, and is
  labeled incomplete for live use. Claude interactive-session delivery ships as
  the P2-07 manual handoff and stays a tracked follow-up. Running the live Codex
  smoke later needs a machine with the Codex CLI and a login.

- D125 (Codex parity priority, 2026-11-19): The user required full Codex parity
  ("i need parity"), reversing D122. Every offering in
  spec/offering-capabilities.json must run natively on the Codex CLI with the
  same stages, gates, recovery and outputs it has on Claude Code, with no Claude
  fallback. The plan is spec/codex-parity-completion-matrix.md; CP-00 is the
  finished security-audit work. spec/contracts/codex-parity-priority.md approves
  wave 1 (CP-01, CP-02, CP-03; 13 features) and five root decisions: catalog
  schema v2 accepted alongside v1 (the frozen OC-01 fixture equals the
  production catalog, so v1 cannot be replaced); security-audit stays
  unavailable on Codex in wave 1; shared-host leaves pass --ignore-user-config
  (its live effect is untested until a bounded probe is authorized); held
  checkpoint calls stay terminal in wave 1; the host reuses REGISTRY_MISMATCH.
  Features are frozen one at a time (CP-01a first), as the security-audit
  priority did. Phase 3 stays unlaunched until this priority closes.
- D126 (Codex parity wave 2, 2026-11-20): The user asked to autobuild the rest
  of the waves and authorized (option 1A) a bounded live Codex 0.167.0 probe plus
  one live smoke per wave, a $400 estimated cap on the paid runs, merging freeze
  PRs and hunt-passing build PRs, and continuous work. The probe showed
  --ignore-user-config stops $CODEX_HOME/config.toml from loading, the three
  gpt-6 model ids work, and the agents.* keys are accepted (effect untested). The
  wave-1 smoke showed real Codex writes {"json":...} under --output-schema but
  enforces only that wrapper, so a semantically wrong reply fails at decode, and
  role bodies hard-code ~/.claude skill paths (docs/evidence/
  codex-live-2026-11-20.md). spec/contracts/codex-parity-priority.md now approves
  wave 2: CP-04 blueprint, CP-05 QA/loop, a held-call reconcile command, and three
  wave-1 amendments (CP-02h strict schema to Codex, CP-03d role-body skill paths,
  CP-02g oversize prompt as a failed leaf), 13 features in four tiers, with root
  decisions W2-1..W2-10. No QA or loop catalog offering is added in wave 2;
  blueprint becomes codex partial at CP-04e. A freeze never leaves a passing
  frozen test red on main (W2-10).
- D127 (ci-optimizer priority, 2026-11-22): After Codex parity wave 2 closed, the
  user approved the harness-level CI optimization capability as its own priority
  with a separate $75 estimated cap for its autobuild run (11 features plus the
  final hunt). Plan review (SMALL): the engine is `autobuild ci` in the autobuild
  tool with per-machine data in the state home and policy in an optional
  `ciOptimizer` key (1A); the fast tier reuses step `paths` and escalates to the
  full gate on unmapped, CI, manifest, lockfile or autobuild.json changes (2A);
  frozen tests run offline on recorded real GitHub API responses and a
  Python/GitLab fixture, with the live demo after merge (3A); the only automatic
  change is recalibrating `shardWeight` when the computed slowest shard improves,
  everything else is proposed (4A). Deferred to a later hash-pin amendment PR: the
  ci-optimizer skill offering, discovery by new sessions and a verify fast path.
  CI cache hit rate and runner utilization are reported as unknown. Contract:
  spec/contracts/ci-optimizer-priority.md (CO-01..CO-11). The freeze also adds
  the codex-parity, security-audit and native-runtime acceptance suites as gate
  steps, so moving featuresFile drops no coverage.

- D128 (CP-09, 2026-12-06): The user approved (all defaults) CP-09 as both readings
  of the batch: first a Codex regression matrix for autobuild and bughunt plus three
  small fixes (core owns the Codex result reader and model map; Codex dollars shown
  as unknown; one wait loop), then moving autobuild and the hunt onto the shared
  launcher. Built by hand, test before code, because the installed autobuild runs
  from this checkout. Each caller keeps its current Codex flags: no autobuild or
  hunt step gains --ignore-user-config, which stops user hooks and so the Codex
  review gate. Claude-only dollar and turn caps on a Codex run get a launch notice,
  not a refusal. D126's merge authority applies (hunt pass and green CI).
  Contract: spec/contracts/codex-parity-cp-09.md.

- D129 (CP-09 Part 2, 2026-12-06): The user chose "launcher only" (1A) for the
  hunt. Part 2 ends with one Codex argv builder, core's codexExecArgs, and one
  Codex spawner for autobuild and /build-app, core's runCodexExec. The hunt
  builds its argv with codexExecArgs but keeps its own orchestration, failure
  handling, artifacts and model-free runner step. Moving the hunt onto
  createNativeRuntime and adding a host-command leaf are dropped: they would
  change the hunt's exit codes, per-step cwd and env, artifact names and the
  runner refusal cp-02c pins. Each launch keeps today's exact argv (cp-09a,
  cp-09e pins): core gains an ignoreUserConfig option (default on, so existing
  callers are unchanged) and a schema-first output order for the hunt. Defaults
  taken: /build-app's launches are pinned before they move; autobuild's logs
  become owner-only (0o600), as core writes them.

- D130 (G8, 2026-12-07): The user chose "split by meaning" (3A), then, once a
  catalog cycle turned up, "into native-runtime" (3A1). native-runtime already
  depends on run-records, and the launch code needs native-runtime's model map,
  so the doctor in run-records could not import it; today that cycle is hidden
  behind its import of autobuild's config. So the managed-launch settings (backend,
  models and their sources, binaries, Codex session settings, concurrency:
  launch-settings.mjs), the Codex install finder, resolveSettings, DOCTOR_EFFORTS
  and the run-record adapters move to native-runtime; inspectDoctor, which checks
  an autobuild.json against everything autobuild's launcher refuses, moves to
  graphs/autobuild; run-records keeps records, store and tracking. autobuild's
  resolveManagedConfig is core's launch part plus its own gate, CI, evidence and
  dollar-cap checks. One declared change: resolveSettings no longer refuses
  autobuild-only settings (inspectDoctor still does). Old import paths in
  graphs/autobuild re-export core.

- D131 (G4 step 2, 2026-12-07): The user chose "availability codes only" (2A).
  A native leaf that failed with USAGE_LIMIT, AUTH or BILLING reaches the graph
  as "Native runtime: LEAF_FAILED (<code>)." and the six graphs' shared
  nodeFailure adds what to do: start a new run once the limit resets, or after
  logging in again; a person resolves billing. "A new run", because resuming the
  same invocation replays the stored failure. Every other leaf code, PROMPT_TOO_LARGE included,
  stays in the checkpoint row only, as CP-02g decided, and the message stays
  "Native runtime: LEAF_FAILED.". The user also chose the Claude launcher (one
  Claude -p argv builder and spawner in core) as G4's next piece.

- D132 (G4 Claude launcher, 2026-12-07): core's claude-exec.mjs is the one Claude
  -p argv builder (claudeExecArgs) and spawner (runClaudeExec); autobuild's
  session and probe, /build-app's slices, native CLIs and probe, and the hunt
  bench and autobuild's final hunt launch through it. The process supervision moved
  from codex-exec.mjs to supervise.mjs, shared by both launchers, with four options
  the Claude launches need: stdin from /dev/null, no process group of their own, no
  deadline, and one log for both streams. Every launch keeps the argv, environment,
  directory, stdio, group, tracking and exit codes pinned before the move, except:
  Claude logs become owner-only (0600) and a grouped child's leftover descendants
  are killed when it ends (both as D129 took them for Codex); beforeLaunch runs
  before the logs are opened; a spawn that throws resolves 127; a tracking hook
  that throws now kills the child; deadlines above 2^31-1 ms wait instead of
  firing at once; the launcher refuses unknown options and a zero or negative
  deadline; autobuild's final hunt passes --max-budget-usd after --model instead
  of last (named flags; untested against the real claude binary). autobuild
  refuses a non-numeric or non-positive Claude turn or dollar cap, or hunt timeout,
  at load, where it used to pass it on to claude; /build-app treats a zero or
  negative HARNESS_BUILD_SESSION_TIMEOUT_MS as unset (6 h), as it already treated
  an unreadable one.

- D133 (G4 usage-limit pause, part 1, 2026-12-07): The user chose pause and resume
  the same run (1A), graph-host runs first (2A), and the CLI side waits, then
  resumes (3A, part 2). On the CP-02d file store a leaf that fails with USAGE_LIMIT
  is deferred, not failed: its row becomes `deferred`, settle answers a pause with
  blocker `paused_usage_limit` (the runtime now accepts it), so no new leaf starts,
  and the graph host exits 3 USAGE_LIMIT_PAUSED with no result.json. Running the
  same invocation again sends the deferred leaf again; every leaf that returned
  replays. /dev resumes with its invocationId. The QA loop drops its in-flight
  invocation on that code (a pause holds no call), so its next run, and /build-app
  resume, start the final QA over: /build-app rebuilds the QA's tree from
  integration, where replayed fixes would be missing. /blueprint and /release-pr
  start the stage over. AUTH, BILLING and every other code still fail and replay.
  Declared: a graph-host run that meets a usage limit no longer exits 0 with an
  escalated result; a leaf stopped part-way through a writable session is sent
  again on the tree it left; the deferred attempt's usage is dropped; land's merge
  marker still refuses a second merge; a crash between a deferred call's re-dispatch
  and the provider leaves a held row; older run directories keep their failed rows.
  CP-02d, CP-02e, CP-05a, CP-05b, CP-05d, native-runtime-executor and the runtime's
  pause blockers are amended in place. Out of scope: security-audit's journal, the native
  hunt (exit 8), the Claude Workflow path. Spec: spec/contracts/g4-limit-pause.md.

- D134 (G4 2a, 2026-12-08): /build-app's final QA never resumes an earlier QA
  invocation whose tree it has rebuilt. The driver rebuilds slice/final from
  integration before every final QA (setAside keeps the old tree on
  attempt/final-*). The QA loop keeps an invocation in flight after a host failure
  whose run directory exists, and after it is killed by a driver stop or session
  timeout; the next /build-app run after `resume` then resumed it on the rebuilt
  tree, replaying finished fixes whose edits were not there, so a run could report a
  fix the code does not have. Fix: the QA loop takes an optional args key `fresh`
  (boolean) and the driver always passes `true`. It drops the inflight invocation
  unless part of it may still be running: a checkpoint lock in its run (exit 4
  OWNER_BUSY) or a held or corrupt call (exit 4 CHECKPOINT_UNCERTAIN), read with
  `graph-reconcile list`, keep the old refusal so a person settles it first. Found
  by the sanity audits of D133 part 1 and of this change and by the advisor for
  part 2 (a stop during a multi-hour wait would make it common); reachable on main
  through any driver stop or timeout during the final QA. CP-05d is amended.

- D135 (G4 usage-limit wait, part 2, 2026-12-08): The user chose the resumed run
  as the probe (2A) over a one-turn Codex probe. After an attempt that ends
  USAGE_LIMIT_PAUSED, runGraphHost closes the runtime and the store (releasing the
  run lock), sleeps limitWait.everyMs, reopens the store and runs the same
  invocation again: finished leaves replay, the deferred leaf is sent again on its
  own model. It stops on any other outcome, when another wait would pass
  limitWait.maxMs, when less working time is left than the floor (10 s, or a quarter
  of timeoutMs if that is more, plus the CLI provider's own leaf margin, graceMs +
  500 ms), or on an abort, which ends a wait at once and leaves
  the run paused and resumable. The host CLI checks its parent once a second; once it
  is gone (a QA loop killed alone cannot forward a signal through spawnSync), a wait
  ends the same way and no further attempt starts, so an orphan never wakes to send
  old fixes into a tree a newer QA owns. timeoutMs now bounds working time across attempts; waits
  are not counted. Defaults: every 30 minutes, up to 26 hours (autobuild's).
  limitWait is an optional library option and CLI args key; no caller passes it.
  A reopen that finds the lock held ends exit 4 OWNER_BUSY. Declared: the four
  CLIs can block silently for up to 26 hours (SIGTERM or Ctrl-C stops them
  cleanly); /build-app's session timeout (6 h) still bounds its final QA, wait
  included, and resume then starts it over (D134); a usage-limited land merger
  waits, then the merge marker refuses it again (MERGE_ALREADY_ATTEMPTED). Untested
  live: that a limited Codex request fails at once, and that limits are per model.
  CP-02e is amended in place; spec/contracts/g4-limit-pause.md Part 2.

- D136 (G5.1a, 2026-12-08): The user chose a codex block in agent-config.json (1A),
  named endpoints in PandaStack config (2A, G5.2) and a named key variable hidden
  from tools (3A, G5.3). G5.1a: agent-config.json gains a required `codex` block
  (advisor, subagents, agentOverrides; efforts from CODEX_EFFORTS, the runtime's
  list, now defined in scripts/agent-config.mjs and re-exported as DOCTOR_EFFORTS).
  codexRole(config, agentType) mirrors agentRole. Native Codex leaves
  (createCodexResolveLeaf; the exported resolveLeaf reads agent-config.json from the
  code tree once per process) and security-audit (workflowCodexModels,
  auditLeafSelection) take model and effort from it by agent type; the workflow
  literal's model and effort stay Claude's pins and are not read for Codex. The
  shipped block reproduces the old alias table for every node the native selection
  accepts (29 of 39) and for security-audit's preflight list and resolver (pinned). Declared:
  an unmapped claude-* literal no longer refuses a native leaf; a hand-edited literal
  effort no longer changes Codex; editing the claude block no longer changes native
  Codex leaves; a config without `codex` is refused (two test fixtures updated).
  CP-02c amended in place (its cases that varied the request now check the role).
  Files on autobuild.json's frozen list edited: agent-config.json,
  scripts/agent-config.mjs, scripts/configure-agents.mjs, the cp-02c test and
  contract, p1-06 and run-followup.
  G5.1b moves autobuild, /build-app, the hunt and init off the alias table.

- D137 (G5.1b, 2026-12-08): agent-config.json's codex block gains orchestrator and
  probe (model only: autobuild's session effort stays the codex.reasoningEffort
  launch setting, the probe's is fixed). On Codex, launch settings' default model,
  subagent model and probe model come from the block (source `central`), and
  /build-app and the hunt share codexProjectlessConfig for repositories with no
  autobuild.json. A typed Claude name maps to a fixed codex role (opus orchestrator,
  fable advisor, sonnet subagents, haiku probe), never through the claude block;
  codex-models.mjs keeps only that mapping, with no model ids. `autobuild init
  --backend codex` writes no model ids. A guard keeps Codex model ids out of code
  files. Declared: the doctor and preflight label Codex default models `central`
  (run records stay `runtime`); init output changes; a typed name follows the codex
  block; validation refuses a Claude name as a codex model. The typed-name mapping is
  the old table's exactly (fable only exact), checked on 23 inputs. Tests amended: cp-09b
  (frozen; it mapped codexModel as a map callback), run-doctor (source label),
  p1-06 (frozen), run-followup and G5.1a's test (the new roles).

- D138 (G5.2a, 2026-12-09): named Codex endpoints (owner decision 2A). agent-config's
  codex block may define `endpoints.<name>`: a baseUrl (https, or http to loopback
  only; URL's own form; printable ASCII with no quote or backslash; no credentials,
  query, fragment or trailing slash) and the
  same roles as the block. No key field until G5.3. A run names one explicitly, never
  through the environment or a config default, so a nested launch cannot silently
  drop it; this PR adds the graph host's `codexEndpoint` (library and args file), and
  G5.2b and G5.2c add the wrappers and the other paths. The selection provider becomes
  `codex@<name>:<digest of the -c overrides>`, which the runtime already keeps in
  every binding and receipt, so a rerun under another endpoint, none or a moved URL
  stops with CONFLICT and nothing is sent; no runtime change. Without an endpoint
  every argv, selection and binding is unchanged. codexExecArgs adds
  `-c model_provider="pandastack-<name>"` and its model_providers entry
  (wire_api responses, requires_openai_auth=false). The provider takes an optional
  agentConfig (cp-02b amended) and accepts a `codex@…` selection only when that config
  still defines it, unchanged (a library caller naming an endpoint must not pass its
  own agentConfig). Graph host: exit 2 ENDPOINT_UNKNOWN, or AGENT_CONFIG_INVALID for
  a missing, unreadable or invalid config (cp-02e amended; cp-02c and G5.1 contracts
  note the new optional parameters). Evidence: a real Codex 0.173, logged in and
  with OPENAI_API_KEY set, ran a leaf on a loopback fake endpoint and sent no
  Authorization header (docs/evidence/codex-endpoint-probe-2026-12-09.md); with
  requires_openai_auth=true it sent a Bearer credential, so the probe detects one.
  Declared: an endpoint also gets Codex's x-codex-turn-metadata header (installation
  and session ids, the workspace's absolute path, git remote URLs, latest commit,
  dirty flag), which PandaStack cannot remove. configure-agents now checks an
  endpoint's override names. Frozen files edited: scripts/agent-config.mjs,
  scripts/configure-agents.mjs, cp-02b, cp-02c, cp-02e, the G5.1 contract, the new
  contract and test.

- D139 (2026-12-21): a Codex leaf's environment keeps `TMPDIR` (owner decision 1A). The native
  /dev, /blueprint and /release-pr args files, and /build-app's QA-loop args (`leafEnv`), gave a leaf
  only HOME, CODEX_HOME and PATH. On macOS that drops TMPDIR, so a leaf's temp files go to /tmp. Measured
  on a clean main (037fee0), autobuild suite: 459/0 normally; 455/4 inside `codex sandbox -P :workspace`
  (the 4 pid-inspection tests); 459/0 with env -i HOME CODEX_HOME PATH; 371/88 with both, the result a
  native /dev checker reported; 455/4 with both plus TMPDIR. So a native /dev on Codex on macOS could not
  pass this repo's own suite. Now the rule is `HOME`, `CODEX_HOME` and `TMPDIR` when they are set, and
  `PATH` (release-pr keeps its GH_CONFIG_DIR and GH_HOST). TMPDIR is a path, never a secret; TMP and TEMP
  stay out. Why /tmp fails inside the sandbox was not isolated further (untested). Frozen files edited:
  spec/contracts/codex-parity-cp-04e.md. Also the three SKILL.md files and their entrySha256 pins in
  spec/offering-capabilities.json, codex-session.mjs and its test, and the two runner-prose tests.

- D140 (2026-12-21): new shipped models (owner request). Claude: subagents move from `sonnet` to `opus`,
  so the orchestrator and every subagent run Opus; the advisor stays `fable`, and `checker`, `runner` and
  `release-checker` stay `haiku`. Codex: the orchestrator and subagents run `gpt-6.2-sol` and the advisor
  `gpt-6.3-astra` (were `gpt-6-astra`, `gpt-6.1-sol` and `gpt-6-astra`); the probe and the three overrides
  stay `gpt-6-luna`. Both ids answered a live `codex exec` on codex-cli 0.179.0. The Claude alias, not an
  id, is pinned: measured, Claude Code 2.1.352 resolves `opus` to claude-opus-5-5 and 2.1.354 to
  claude-opus-5-6, while 2.1.352 given the id claude-opus-5-6 warns "unrecognized model" and disables its
  advisor tool. Why the Codex change rides along: typed Claude names map to Codex roles (D137), so `opus`
  subagents alone would have moved every native Codex subagent leaf onto the Codex orchestrator model; the
  hunt runner test caught it, and now both roles share `gpt-6.2-sol`. That test now expects the configured
  subagent model rather than a literal id. Found on the way: `configure-agents sync` rewrote the six
  workflow files but not their `sha256` pins in spec/offering-capabilities.json, so the native runtime
  refused every graph with REGISTRY_MISMATCH (36 workflow-suite failures). `sync` now re-pins those six
  hashes from the bytes it renders, changing only the 64-hex values, and `check` fails on a stale pin.
  Tests that pinned the old ids now read the shipped config: tests/shipped-models.mjs holds the D137
  family-to-role table once, for tests only. Frozen files edited: agent-config.json, settings.json,
  scripts/configure-agents.mjs, tests/agent-config.test.mjs, graphs/hunt/test-native/native-runner.test.mjs,
  graphs/autobuild/tool/test/codex.test.mjs, graphs/autobuild/tool/test/provider-status.test.mjs,
  tests/run-edge-validation.test.mjs, tests/run-launch-parity.test.mjs.
  A /bughunt at 056efaa found two more. F1: the gated acceptance suites pinned the old ids (at that head
  Codex parity failed 13 and Phase 1 6, against 835/0 and 220/0 at main). The acceptance pins keep literal
  ids, now the shipped ones, so an unintended config change still trips them; the unit tests in tests/
  read the config instead. The G5 node pins are now keyed by agent type, the key the selection uses:
  the old table of each node's Claude literal agreed with the role's model only by coincidence. F2: the
  native hunt's referee ran on `config.model`, the orchestrator's model, a known limit in the G5 contract
  that was harmless while the orchestrator and advisor shared a model. It now runs
  `codexRole(config, 'advisor')` like every other native advisor leaf, Codex `resolveSettings` reports
  that model (source `central`) whatever overrides the orchestrator, and the contract lifts the limit.
  The fake source-only Codex catalog now defaults to `gpt-6.2-sol`, so the Linux-only security-audit e2e
  preflights the shipped model; macOS skips it, so Linux CI is its test. Frozen files also edited:
  acceptance/codex-parity/{cp-02a-codex-exec, cp-02c-codex-selection, cp-02e-graph-host,
  cp-02f-native-graphs, cp-09b-core-owns-codex, cp-09f-hunt-argv, g5-codex-defaults,
  g5-codex-models}.test.mjs, acceptance/phase1/p1-03.test.mjs, acceptance/phase1/p1-09-precedence.cases.mjs
  and spec/contracts/g5-codex-models.md.
- HF-01 iteration 2 (2026-12-05): Retain the existing product implementation and
  catalog hash because the frozen acceptance test passes all 20 cases before
  any edit in this iteration. Reproduce the reported host progress failure
  using its exact read-only heading predicate: `## HF-01` lacks the required
  trailing space/title. Append `## HF-01 — Failed-hunt escalation revalidated`
  with fresh command results, preserving the original iteration record. No
  frozen harness or test changes are needed. Keep this correction limited to
  the two required documentation files; store verification output under
  logs/evidence/hf-01-iteration-2. The outer harness still owns pass flags,
  staging, commits and the commit gate. Full regressions and broad review
  remain pending for the PR.

- HF-02 (2026-12-05): The selected feature and its frozen contract supersede
  historical feature priorities for this builder session. Implement detection
  only in hunt intake: import the frozen `featuresWithoutPasses` helper and
  compare committed merge-base/head content through the existing hook-free Git
  wrapper. Require unchanged configuration and test blobs, normalized relative
  paths, and only exact false-to-true transitions with unique flipped ids.
  Always emit `acceptance`, using null for absent, invalid or unreadable inputs;
  no new test execution, disposition policy or isolation path is introduced.
  Validate Git object type as well as identity so a directory cannot masquerade
  as an acceptance test. Add new implementation tests for dirty working files,
  path grammar, malformed feature data, non-blob tests and Git read failures;
  preserve all existing tests and gates. Store logs under logs/evidence/hf-02.
  Follow the Codex backend override: the outer harness owns staging, commits
  and pass flags. Full regressions and broad review remain pending for the PR.

- D141 (2026-12-21, SQA-HV) Native Codex /dev runs its checker gates through
  the host's fixed installed verifier. On the measured Mac, enabling network
  access in workspace-write still left process inspection and loopback listen
  unavailable. No model gets broader permissions. Implementer and fixer run
  focused tests under an explicit header so full verification can reach the
  independent gate. Claude and the generic CLI retain the default instructions.
  This grants uncommitted project code host account access before review.
  Use a trusted separate kit and project on a dedicated clean account.
  SQA-HV2 (2026-12-22) keeps evidence with the invocation but moves private
  HOME and TMPDIR to disposable siblings under the OS account home. Suite
  exports reject temporary paths under .git. A versioned account home
  refuses verification instead of placing scratch in another checkout.
  Bare checkout normalization also replaces the shared prefix in sibling
  paths such as repo-2 when the checkout is repo. This is acceptable for
  failure keys because the original evidence and verdict stay unchanged.
  See spec/contracts/dev-host-verification.md for evidence and replay limits.
  Repeat runs preserve failure keys for the tested Node spec/TAP, npm,
  pnpm, Bun, Go test, gofmt, go vet and Terraform fmt/validate fixtures.
  Other logs can vary. Even with a different key on every failed check,
  harness-repair escalates after MAX_FIX_ROUNDS (default 3) fixer rounds.
  This PR adds one new file under the frozen spec/ prefix,
  spec/contracts/dev-host-verification.md, and edits one existing frozen
  file, .gitignore, to ignore the four host-verification fixture directories
  the tests create in the repo root (system temp roots are forbidden there).
  Including the hunt regressions, this change spans 1219 lines (+1192/-27)
  across 16 files. The first hunt found four defects in this change. Splitting
  the fixes into a later PR would ship two known high-severity bugs in
  monorepo verification and scratch cleanup.

- D142 (2026-12-22, SQA-CHROOT) The operator can declare a site QA browser
  run with `autobuild mac run NAME --backend codex --site-qa-browser` or the
  corresponding sandboxed Linux run. The flag adds only SYS_CHROOT after
  dropping all capabilities. It applies to the entire runner, builder included.
  Services, doctor and ordinary runs keep their existing permissions. Project
  browser settings and diagnostics cannot grant the capability.
  In muzi’s Lima guest bisect, Playwright 1.62.1 full Chromium with
  chromiumSandbox enabled failed with all capabilities dropped. The default
  set worked. Of 11 defaults tried individually, only SYS_CHROOT worked.
  The live Chromium spike passed all seven cases with that capability.
  `seccomp=unconfined` also launched Chromium during diagnosis only. The
  proposed seccomp gating of chroot on SYS_CHROOT remains untested.
  Site QA evidence needs nested unshare --mount-proc. Refuse hunt-off and
  PR-first requests. Keep default seccomp, no-new-privileges and the
  existing hunt /proc policy.

- D143 (2026-12-23, DEV-SCOPE) The owner chose detection and escalation.
  Each /dev editing call gets literal files from the approved plan. A
  component owns its own list. Cross-component acceptance rework and QA
  fixes use the union. On drift, stop and report the paths, leaving edits
  for human resolution. Automatic restoration is deferred. Zero QA rounds
  means check without fixing. See spec/contracts/dev-leaf-scope.md.
  Checker failures keep their diagnostics. Native drift reports keep the
  full evidence in the proof and sample up to 50 paths in the completion.
  To allow first-run tool caches, verify treats a newly created directory
  with an exact `*` line in its own .gitignore as an opaque ignored boundary.
  Include test paths in files. Nested checkouts are opaque. Above 50,000
  non-ignored entries or 256 MiB of file content, /dev refuses the snapshot.
  Ignore untracked build output in .gitignore or reduce the worktree.
  The owner approved adding `tests/a.test.js` to the frozen CP-02f sample
  plan's `files` because its `tests` already names that path. This lets the
  fixture reach the unchanged plan-byte and dispatch assertions.

- D144 (2026-12-30, RUN-RECORDS-MAC) Run records work on macOS (extends D22).
  macOS has no /proc/self/fd, and Node has no openat. Each store operation
  runs in a short child process, which may change its own directory: it opens
  every path component without following links, enters it, and compares device
  and inode with the open descriptor before it goes on. Record I/O is then
  relative to that directory. A mismatch ends in IO_ERROR with nothing written
  elsewhere. Linux and WSL keep the D22 anchors. The decision queue and the
  audit journal stay on Linux, because SQLite opens its files by path name.
  Placement (see spec/contracts/phase1-store-location.md) also compares folders
  by device and inode now, on every system: a path in another letter case led
  into the project. This only adds refusals, except that another spelling of
  the allowed pandastack-runs folder stays allowed. A missing store folder is
  made, checked again, and only then gets a record.
