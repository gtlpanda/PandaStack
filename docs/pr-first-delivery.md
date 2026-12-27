# PR-first delivery

Use this opt-in mode when code should reach a draft PR before long regression
runs and broad reviews. Full mode remains the default. PandaStack's current
project configuration opts in; other projects must choose it explicitly.

## Configure the project

Merge these fields into the existing `autobuild.json`. Preserve the existing
`gate`, runners, acceptance files and frozen-input rules.

```json
{
  "deliveryMode": "pr-first",
  "commitGate": [
    { "name": "secrets", "command": "your-project-secret-scan" },
    { "name": "whitespace", "command": "git diff --check" }
  ]
}
```

Replace the secret-scan placeholder with a real installed command that includes
new files. PandaStack's config uses its own scanner over tracked and untracked,
nonignored files. `commitGate` defaults to an empty list: add the fast checks your
project needs. Current-feature acceptance remains mandatory, including browser
acceptance; skipping browser regressions does not skip the current feature.

Run `autobuild run --backend codex --delivery-mode pr-first`, or choose
`--backend claude`. Precedence is CLI override, `AUTOBUILD_DELIVERY_MODE`, then
project config. Both backend child sessions receive the chosen mode. The draft
PR hook and build-app read repository config, so a CLI-only override does not
opt those paths in.

## What runs where

| Step | Before a feature commit | At the PR stage |
| --- | --- | --- |
| Current feature acceptance | Required | Included for passing features in full check |
| Frozen inputs and host Git controls | Required | Preserved |
| Named `commitGate` commands | Required | Run separately if not also in `gate` |
| Full configured `gate` and prior-feature regressions | Deferred | Run `autobuild check --phase full` |
| Periodic/final review and hunt | Deferred | Review separately; full check does not launch model reviews |
| Merge or deploy | Not granted | Requires checks and explicit authorization |

`autobuild check` defaults to full even in PR-first mode. For a standalone focused
check, specify `--phase commit --feature ID --base <current-head-sha>`; the explicit
base avoids reusing a saved builder session's older base. Configure your PR CI to
run the full check as a required job. PandaStack's `test` job does this, including
its unchanged baseline suite and accepted-feature tests.

The Linux CI runner reports the Windows-mounted permission case as skipped when
no Windows mount exists; Linux permission cases still run. Set
`SA_SNAPSHOT_MOUNT_PARENT` on a WSL host to run that platform check explicitly.
A missing explicitly configured mount remains a failure, never a silent skip.

## Delivery status

Autobuild requires a clean committed tree before final handoff and verifies the
head and tree remain unchanged after its commit checks. It writes
`<stateDir>/delivery-status.json` with the head SHA, `ready_for_pr`,
`fullGate: pending`, `review: pending`, `hunt: deferred` and `mergeReady: false`.
Starting a new owned run invalidates old readiness. Finishing the last feature
on the last allowed iteration still permits handoff without another builder.

Autobuild does not push or open a PR. With repository opt-in, explicitly use
`gh pr create --draft` to open one before the hunt. The build-app driver retains
per-slice verification and opens a draft with `awaiting_review`; `--no-pr` returns
`ready_for_pr` without pushing. An existing non-draft PR is not relabeled as a
verified draft by the driver. Build-app remains a Claude-based driver; this mode
does not establish full Codex workflow parity.

## Failure and recovery

Failed focused acceptance or commit checks prevent acceptance and retain work.
Full-check failures in CI block merge while the draft PR remains available for
review. Read the named failed check rather than treating every stop as a model
refusal. Check `autobuild status` for the actual live-loop state.

A trusted provider refusal ends builder/review/probe work with exit15. Native
hunt refusals return exit12 and persist a repository refusal receipt and bounded
provisional status/report. In a discover hunt a declined hunter or reproducer is
recorded and the other steps finish; any other decline stops the hunt. Later
hunt entry stops without new inference. A
completed model response is not a reproduced bug or verified fix. Partial report
failure does not clear the refusal; inspect retained evidence without retrying
refused work or switching providers. Historical incidents are not automatically
adopted by installing the new runner. Existing blocked reproductions remain
blocked and their evidence limitations remain in effect.

## Hand off a blocked review

The owner can record a decision in an independent terminal with `node scripts/pandastack.mjs refusal resolve ID --reason "review notes"` after checking `refusal list` and `refusal show ID`. Check the repository and digest before typing the displayed challenge. This deters cooperating agents. Terminal automation and same-user file writes remain possible. A decision grants no review coverage.

Run the read-only status check in the checkout that retained the refusal. The
receipt lives in the common Git directory and applies across branches and
worktrees. Other clones do not share that directory. A green CI result or an
empty status in another clone cannot resolve the original incident.

```sh
node graphs/hunt/skills/bughunt/review-status.mjs status \
  --repo . --head HEAD --base origin/main
```

The exit code describes the status query. Read the JSON to determine coverage.
For a provider refusal, compare `refusedHead` with `head` and record `leafId`,
`observedAt`, the report state and provisional coverage. Keep the receipt,
status and report paths local. Use the report only when its state is `current`.
If metadata is corrupt or missing, preserve the original files and record the gap.

For separate review, list the affected change, subsequent fixes and their
independent test results by commit. Identify unverified scenarios explicitly.
The handoff is evidence for a decision about the incident. It grants no
permission to retry, switch providers, remove the receipt or merge. A blocked
code change still needs valid review coverage before publication.

## Return to full mode

Set `deliveryMode` to `full` and remove any PR-first environment override, or use
`autobuild run --delivery-mode full` for one run. Restore project config to full
as well to disable the draft-PR hook exception. Original full gates are retained.
This does not clear a provider refusal, grant merge permission or complete an
unfinished review.
