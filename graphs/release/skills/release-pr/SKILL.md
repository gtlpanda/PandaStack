---
name: release-pr
description: Release one green pull request with the release graph - docs into the PR, readiness on the exact head commit, a merge you approve for that head, then deploy evidence for the merge commit and health checks. Never merges or rolls back without you. Use when the user says "/release-pr [PR#]", "release this PR", "merge and deploy this", or "ship it" for a PR the dev and QA graphs already made green.
---

# /release-pr

You are the orchestrator for the `release-flow` workflow. The workflow takes
instant snapshots and does one thing per stage; you own the clock (every wait),
the commits, the push, the approval question, and the saved state. Invoking
`/release-pr` is the user's opt-in to the Workflow tool for this release.

Never merge, revert, force-push, or deploy yourself. The merge happens only
inside stage `land`, only with an approval the user gave for one exact head.

## Codex runner

If you are running in Codex, use the Codex runner section; in Claude Code, use the sections below.

On Codex, you drive the `release-flow` graph through the CLI beside this file
(`release-native.mjs`). Never invoke Claude or the Workflow tool, and never
fall back to another provider. The Setup section's workflow call is replaced
by the commands below; sections 1 to 6 still say what to show, ask, commit,
push and wait for, and you still own every wait and the approval question.

The roots. Replace every `<installed-skill-dir>` with the absolute path of the
installed skill directory (a symlink), then run:

```bash
SKILL_DIR="$(cd -P -- "<installed-skill-dir>" && pwd -P)"
ROOT="$(cd -P -- "$SKILL_DIR/../../../.." && pwd -P)"
CODEX="$(command -v codex)"
```

`SKILL_DIR` is the real directory holding this file, `ROOT` the installation
root four levels above it, and `CODEX` the absolute path of `codex` on `PATH`.
If `CODEX` is empty, say codex is not on `PATH` and stop.

The command. It reads one JSON args file (an absolute path) that you write
with exactly the keys in the table:

```bash
node "$SKILL_DIR/release-native.mjs" <docs|ready|approve|land|verify> --args-file <file>
```

| verb | replaces | args file keys (optional in brackets) |
|---|---|---|
| `docs` | stage `docs` (1) | `repo`, `pr`, `installationRoot` (`ROOT`), `codexBin` (`CODEX`), `env`, `timeoutMs`, [`codexEndpoint`] |
| `ready` | stage `ready` (2) | `repo`, `pr`, `installationRoot` (`ROOT`), `codexBin` (`CODEX`), `env`, `timeoutMs`, [`codexEndpoint`] |
| `approve` | the approval (4) | `repo`, `pr`, `head`, `base` |
| `land` | stage `land` (5) | `repo`, `pr`, `installationRoot` (`ROOT`), `codexBin` (`CODEX`), `env`, `timeoutMs`, [`codexEndpoint`] |
| `verify` | stage `verify` (3, 6) | `repo`, `pr`, `installationRoot` (`ROOT`), `codexBin` (`CODEX`), `env`, `timeoutMs`, [`verifyRound`], [`prior`], [`codexEndpoint`] |

- `repo` is the absolute `REPO` and `pr` the PR number from Setup. The CLI
  keeps the state in the same `harness-release/<pr>` directory Setup names
  and writes every ledger to its `ledger.json`; read the ledger from there.
  Resume from it as Setup says.
- `approve` saves the approval only for the `head` and `base` the last
  `ready` stage reported as `ready-to-merge` (exit 2 `NOT_READY` or
  `HEAD_MISMATCH` otherwise). Run it only after the human chose to merge that
  exact head in step 4. `docs` and `ready` delete any saved approval.
- `land` needs that saved approval (exit 2 `NO_APPROVAL` otherwise) and the
  graph re-reads the head on GitHub: a moved head is `stale`, and the CLI
  deletes the approval. The merge is attempted at most once per pull request:
  once the merger leaf has been dispatched, no later `land` dispatches it
  again (it ends `escalate` with `MERGE_ALREADY_ATTEMPTED` in the reason), and
  `approve` exits 2 `MERGE_ALREADY_ATTEMPTED`. A `land` after an unknown merge
  only reads the state back: if the pull request did merge, it ends `merged`
  and you go on to `verify`. Never work around it; on `escalate`, follow step 5.
- `verify` reads the merge SHA and targets the CLI saved at `merged`.
  `verifyRound` and `prior` are step 3's.
- `timeoutMs` bounds the stage's working time (1001 to 86400000; a usage-limit wait
  is not counted); give each at least an hour.

The leaf environment. `env` is the leaf's whole environment: `HOME`,
`CODEX_HOME` when it is set, `PATH`, and `GH_CONFIG_DIR` and `GH_HOST` when
they are set, copied from your session. The release leaves read `gh`'s stored
login through `HOME`. Nothing else is added, and never a secret: do not put a
token variable (`GH_TOKEN`, `GITHUB_TOKEN`) in an args file. If `gh` here
works only through such a variable, stop and tell the user. The checker,
merger and deploy-watcher leaves run in Codex's workspace-write sandbox with
network access, because they run `gh` and the health checks; the scribe and
advisor leaves get no network.

The endpoint. On Codex, `/release-pr` also takes `--endpoint <name>`: run every
leaf on the named endpoint from `agent-config.json`. Without it, leave
`codexEndpoint` out: every leaf runs on the saved `codex login`. With it, put
`"codexEndpoint": "<name>"` in the args file of every `docs`, `ready`, `land`
and `verify` for that pull request; `approve` sends nothing and refuses the
key. The first stage that runs for a pull request fixes its endpoint, or none,
for every later stage (a named one is recorded in the state directory). A
later stage that leaves the key out, adds it, or names another is refused with
`ENDPOINT_MISMATCH` before anything runs, and a saved approval is kept. Never
drop, add or change the key to get past it: say so and stop; changing a pull
request's endpoint is the human's call. The other endpoint refusals, all exit
2: say so and stop.
- `ENDPOINT_UNKNOWN`: `agent-config.json` does not define the name.
- `ENDPOINT_CHANGED`: its base URL moved since the first stage.
- `ENDPOINT_RECORD_INVALID`: the record in the state directory is damaged.
- `AGENT_CONFIG_INVALID`: `agent-config.json` cannot be read.

An endpoint receives every prompt, every file a leaf reads, what `gh` returns
about the pull request, and Codex's own turn metadata, which includes the
repository's local path, its remotes and its latest commit. Its model also
decides what the checker, merger and deploy-watcher leaves run, with network
access and `gh`'s stored login, and the merger is the leaf that merges. Name
only an endpoint you trust with that, for a repository you are willing to
describe to it (`"$ROOT/spec/contracts/g5-codex-endpoints.md"`, "What an
endpoint receives").

Outputs. A command prints `{status, file, stateDir, invocationId}` (`approve`
prints `{approved, head}`); act on `status` as sections 1 to 6 say. Exit 1 is
bad input, 2 a refusal, 3 a failure, 4 a busy run directory. stderr is one
`{"error"}` line: report it and stop. A refused or failed leaf ends the stage
as `escalate`; it is never retried with another provider, and a merge is never
retried at all. Codex has no push notification: put the PR, the status and the
one action the user must take at the top of your final message.

## Setup

1. `REPO="$(git rev-parse --show-toplevel)"`. PR number: the argument, or
   `gh pr view --json number -q .number` for the current branch. None: stop and ask.
2. State: `D="$(git rev-parse --path-format=absolute --git-path harness-release)/<pr>"`; `mkdir -p "$D"`.
   After every workflow run, write the returned ledger to `$D/ledger.json`
   (inside `.git`, never committed). If `$D/ledger.json` already exists, read it
   and resume from its status instead of starting over: `merged` resumes at
   step 6, `ready-to-merge` at step 4, anything else at step 1.
3. Run the workflow with the Workflow tool, `name: "release-flow"` (if not
   found, `scriptPath` set to the absolute path of `~/.claude/workflows/release-flow.js`),
   args `{"repo": REPO, "pr": <pr>, "stage": <stage>, ...}`.

## 1. Stage `docs`

- `blocked`: report the blockers and stop.
- `needs-config`: show `proposal` as a `## Deploy Configuration` block (format
  in the release-checker agent). Ask the user to confirm or edit it. Write it to
  the repo's `CLAUDE.md` only after they confirm, commit it on the PR's branch
  by name, push, and run stage `docs` again. Never write it unconfirmed.
- `docs-ready`: show `docs.summary`, `docs.for_human`, and the release notes.
  If `docs.touched` is not empty, make sure you are on the PR's branch, commit
  exactly those files by name (`docs: release notes for #<pr>`), and push. Then
  go to stage `ready`.

## 2. Stage `ready`

- `waiting` on `ci`: wait for the checks on that head with a background
  command, `gh pr checks <pr> --watch --interval 30` (run in the background;
  you are notified when it exits). Then run stage `ready` again. Stop after
  `ciWaitMinutes` (default 30) and report what is still running.
- `blocked`: report and stop.
- `ready-to-merge`: go to step 4.

## 3. Waiting on deploys

`waiting` on `deploy` (from stage `verify`): wait in the background for the
named workflow runs (`gh run watch <id>`), or, for status-command targets,
about two minutes, using a background `until` loop rather than a foreground
sleep. Then run stage `verify` again with `verifyRound` one higher and `prior`
set to the previous ledger's `deploy`. Stop after `deployWaitMinutes`
(default 20): report each target as it stands.

## 4. Approval

Show: the PR, its head SHA, base, the checks, every warning, and the release
notes. Ask with AskUserQuestion to **merge #<pr> at <head>** (recommended only
when there are no warnings), or **stop**. On approve, save the approval
`{pr, head, base}` to `$D/approval.json` and run stage `land` with it.

## 5. Stage `land`

- `merged`: save `merge.merge_sha` and `targets`, then run stage `verify` with
  `{"mergeSha": ..., "targets": ..., "verifyRound": 1}`.
- `stale`: say what moved since the approval, delete `$D/approval.json`, and
  go back to stage `ready`. The old approval never carries over.
- `blocked`: report and stop.
- `escalate`: report `reason` exactly. If it says the merge may have happened,
  run `gh pr view <pr> --json state,mergeCommit` and show the result before
  anything else. Never retry the merge.

## 6. Stage `verify`

- `waiting`: step 3.
- `done`: report the merge SHA and each target's verdict with its evidence.
- `done-with-concerns`: the same, plus every UNVERIFIED target and warning,
  and the advisor's diagnosis if there is one.
- `rollback-recommended`: show the advisor's diagnosis and evidence, and ask
  whether to roll back. Never roll back yourself; on yes, the rollback is a
  revert pull request built and released through the same graphs.

End with at most five lines: merged (SHA), deploy verdicts, docs changed,
release notes, anything left for the user.

## Notifications

Whenever the run ends or waits on the user (`done`, `done-with-concerns`,
`rollback-recommended`, `blocked`, `escalate`, `needs-config`, or the approval
question in step 4), send one PushNotification if the tool is available: the
PR, the status, and the one action the user must take, if any (for example
`#276 ready-to-merge at a79b606c: approve the merge`). A user who walked away
must learn the release is waiting on them without checking the session.

## Error recovery

| Failure | Fix |
|---|---|
| No PR for the current branch (`gh pr view --json number` prints nothing) | Stop and ask which PR. |
| Stage `ready` still `waiting` on `ci` after `ciWaitMinutes` | Stop and report the checks still running. |
| Stage `land` returns `stale` | The head moved since the approval: say what moved, delete `$D/approval.json`, and go back to stage `ready`. The old approval never carries over. |
| Stage `land` returns `escalate` saying the merge may have happened | Run `gh pr view <pr> --json state,mergeCommit` and show the result first; never attempt the merge again. |
| Stage `verify` still `waiting` after `deployWaitMinutes` | Stop and report each target as it stands. |
| `rollback-recommended` | Show the advisor's diagnosis and ask; never roll back yourself (a rollback is a revert PR through the same graphs). |
| Codex: `approve` exits 2 `NOT_READY` or `HEAD_MISMATCH` | Run stage `ready` again and approve only the head and base it reports as `ready-to-merge`. |
| Codex: `land` exits 2 `NO_APPROVAL` | Ask for the approval (step 4) and run `approve` before `land`. |
| Codex: a verb exits 3 with `USAGE_LIMIT_PAUSED` | The provider's usage limit was reached, and the verb's own wait for the reset (every 30 minutes, up to 26 hours, silent; SIGTERM or Ctrl-C stops it cleanly) ran out or was stopped: report it and stop. Once it resets the verb can run again; it starts a new invocation. If the limit stopped `land`'s merger, its merge marker refuses a second attempt (`MERGE_ALREADY_ATTEMPTED`): a person checks the PR. |
| Codex: any verb exits 1, 3 or 4 | Report the `{"error"}` line from stderr and stop. |
