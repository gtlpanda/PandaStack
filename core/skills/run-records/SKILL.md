---
name: run-records
description: Validate and store local run metadata and observe a run's lifecycle. Use when code must create, validate or store PandaStack run records.
---

# Run records

Use `records.mjs` to construct run metadata with `createRun`, allowlist settings
with `sanitizeSettings`, and check records with `validateRun` / `validateEvent`.
Validators return problem arrays; construction rejects invalid input with
`INVALID_RECORD`. Provide explicit null for unknown revisions and model/effort
values. Only schema version and parent ID have construction defaults.

Never include prompts, commands, output, credentials, or raw environment values.
Validation rejects unknown fields; settings sanitization drops unknown keys.
The record functions perform no filesystem writes or provider calls. Use
`store.mjs` for immutable local run/event persistence.
Managed launch settings with provenance (`resolveSettings`) and the settings
snapshots taken for autobuild and /build-app runs belong to the native runtime
(`launch-settings.mjs`, `adapters.mjs`). The read-only doctor, `inspectDoctor`,
is autobuild's (`graphs/autobuild/tool/lib/doctor.mjs`); its CLI is
`node scripts/pandastack.mjs doctor --repo PATH --backend codex [--json]`.
Use `tracking.mjs` with `withTrackedRun(options, work)` for lifecycle observation;
`currentRunId()` returns the async-scoped parent. Work returns its integer exit
code unchanged; errors retain identity. Default storage is Git's per-worktree
`pandastack-runs`; `storeDir` overrides `PANDASTACK_RUNS_DIR`. Storage errors warn
without blocking execution. A crash may leave an incomplete run.
Managed stores must be outside both project and runner working trees, including
ignored paths. Only the exact Git metadata `pandastack-runs` namespace and its
descendants are excepted. Non-Git supplied directories are protected too. Placement
is checked before writes; rejection runs work once with null tracking context and
one generic warning, without a fallback store. Direct `createRunStore` callers
retain their choice of directory.

Managed autobuild Claude/Codex and build-app Claude sessions are observed with
root parents. Availability probes and native hunt leaves are excluded. Settings
snapshots describe managed flags, not provider capability. Never infer live
readiness from fake-provider tests; supervisor owns final acceptance evidence.
