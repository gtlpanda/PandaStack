---
name: bughunt
description: Hunt a pull request for real bugs with the hunt graph - map the change's impact, run the specialist hunters it calls for (logic, contract, concurrency, security, errors, regression) in parallel, challenge every finding with a blind skeptic and a referee, reproduce each confirmed one with a failing test run in a sandbox at the head and the merge-base, and report reproduced bugs apart from unverified ones, with a computed disposition. --propose and --fix also repair each reproduced bug at its root in an isolated worktree, proven by the reproduction and the suite, and (--fix) reviewed by an independent verifier with adversarial tests. It never edits your branch, merges, or comments, and never pushes except the one --draft-pr push you approve. Use when the user says "/bughunt [PR# | branch | base..head]", "hunt this PR for bugs", "find the bugs in this PR", or asks whether a PR was reviewed for bugs.
---

# /bughunt

Find the functional defects one change introduced, with evidence, not style
opinions. This build runs **discover mode**:
1. It maps the impact and hunts.
2. A blind skeptic challenges every finding, and the advisor referees the
   contested ones.
3. Every confirmed finding gets a reproduction test. `evidence.mjs` runs it at
   the head and at the merge-base, in a sandbox.
4. You re-run every reproduction yourself before the report, so no agent's
   transcription is the final word.

Two more modes share the same graph:
- **`--propose`** repairs each reproduced bug in a detached worktree. A repair
  is kept only when the reproduction passes with it, fails without it, and the
  suite is no worse. You get the commits to review. No independent verifier
  runs.
- **`--fix`** does the same on a new branch `bughunt/<key>`. An independent
  verifier then reviews each repair and writes adversarial tests that must
  pass. Only then is it committed and marked verified.
- **`--approve F3,F5`** lets a confirmed finding with no reproduction be
  repaired too. Without it, only reproduced findings are.

No mode ever touches the branch under review or merges. The one push is
`--draft-pr` (step 8), only after the human says yes.

These instructions are the opt-in to the Workflow tool for this skill.

## Codex runner

If you are running in Codex, use the Codex runner section; in Claude Code, use the sections below.

When invoked from Codex, run the same graph through the host CLI; do not invoke
Claude or translate a one-shot audit into a ledger. Resolve this installed skill
symlink to find `native-cli.mjs` beside this file:

```bash
node <resolved-skill-dir>/native-cli.mjs --repo <absolute-repo> --base <base-ref> --backend codex --mode discover
```

The native runner reads source-owned graph/agent/lens instructions, launches fresh
Codex leaves, runs evidence/recheck on the host and saves the shared findings
ledger. `--mode propose` and `--mode fix` use isolated repair worktrees and do
not land or push; autobuild uses the existing checked landing path separately.
A nonzero exit or incomplete coverage is not a passing review. Inspect the
printed ledger/report and `review-status.mjs` before publication. Saved Codex CLI
login is used; no Claude dependency or fallback. Model roles come from the
project's autobuild config when present, otherwise Astra/Sol/Luna defaults.
Codex supports time bounds and token telemetry rather than Claude USD budgets.
`--reproduce-on <endpoint>` lets an endpoint from `agent-config.json`
(`codex.endpoints`) write the tests of the confirmed findings; Codex does every other
step. Pass it only when the user names the endpoint: it receives code, and the hunt
prints what else. Only a test that proves the bug counts. With any other result the
finding stays confirmed, as it does when the endpoint declines or fails.
The Workflow-tool steps below apply only to Claude; all evidence, review and
publication requirements still apply to both backends.

A lens the project's `autobuild.json` assigns to Claude before the hunt
(`"bughuntLensProviders": {"security": "claude"}`) is never hunted on Codex: it is
recorded as not covered, assigned to Claude, and the CLI prints
`HUNT: awaiting <lens> on claude ...`. The native runner never launches Claude for
it; any session may run the fill in Claude Code (section 5). `"reproduce": "claude"`
there leaves the tests of the confirmed findings to Claude in the same way.

Before a manual Claude Workflow hunt, check the git common directory for
`native-hunt.lock` or the target state's `native.lock`. If present, stop before
intake or preparation; another provider may own retained work there. Do not
remove an unknown lock. Autobuild and the native CLI acquire the shared lock
before preparation for both providers.

A step the provider declines is a gap in that one hunt, recorded in the ledger
(`declined`) and named in the report. It holds nothing else:

- **Hunter:** its lens is not covered. The CLI says which provider may take it with
  the fill in section 5; no approval is needed.
- **Reproducer:** the finding stays confirmed, with no reproduction. The same fill,
  with `reproduce` among its lenses, lets the other provider write that test.
- **Impact map, skeptic, referee or repair:** the hunt ends unfinished, as for any
  other failure. A hunt on another provider may start at once.

A declined step is never sent to that provider again at the same commit. Never
reword it. An uncovered lens or an open finding is still not a pass.

The gate deters cooperating agents only.
Anyone with ledger write access can fabricate review evidence. Manual save marks
a run done before recheck and reporting. Replayed saves or concurrent rechecks
can overwrite corrections. Finish those steps in order before relying on the result.

## 1. Resolve the target

The review gate (`gate.mjs`, a hook) reads the ledger this skill writes. A PR
opens only once a finished hunt covers its head, and it merges only once that
hunt's disposition is `pass`. Run the hunt, fix what it finds, then open or
merge.

Usage: `/bughunt [<PR number> | <branch> | <base>..<head>] [--base <ref>] [--skip <glob>]... [--propose | --fix] [--approve F<n>,...] [--draft-pr]`,
or `/bughunt [<target>] --fill <lens>[,<lens>...] --base <merge-base>` (section 5).
It reviews committed work only.

```bash
REPO="$(git rev-parse --show-toplevel)"
CONFIG="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
node "$CONFIG/skills/bughunt/intake.mjs" "$REPO" <one of: --pr <n> | --branch <name> | --range <base>..<head>, or none for the current branch> [--base <ref>] [--skip <glob>]...
```

- **Usage and errors.** A bare number is `--pr`, `a..b` is `--range`, and any
  other word is `--branch`. The last line must start with `INTAKE: OK`. On
  `INTAKE: FAIL`, report the reason and stop.
- **The output.**
  - The first line is the intake path. Call its directory `D`. It is
    `<git common dir>/bughunt/<key>`, inside `.git` and never committed.
  - `D/tree` is a detached worktree at the head under review. The agents read
    only that, never your checked-out branch.
- **Skipped files.** Intake skips only what is declared, and only non-code files (data, docs, logs,
  images, patches, archives); code is always hunted.
  - The merge-base's `.gitattributes` can mark paths `bughunt-skip` or `linguist-generated`. Attributes are read
    at the merge-base, so a PR cannot declare its own files skippable.
  - The human may pass `--skip <glob>` (repeatable; `*`, `?`, `**`) for generated output the base does not
    declare yet. Pass one only when the human asks.
  Relay the `skipped N ...` line: every skipped path is in `D/skipped.json`, and the report repeats the
  count and the rules. The hunted head is still the PR's real head.
- **Notes.** Relay every `note:` line it printed:
  - uncommitted changes, which are not reviewed;
  - a base it could not refresh from origin, which may be behind;
  - checkouts of earlier finished hunts that it removed.

## 1b. The fix worktree (`--propose`, `--fix` only)

Repairs happen only in `$D/fix`, a separate worktree at the head under review.

```bash
HEAD_SHA="$(node -p 'require(process.argv[1]).target.head' "$D/intake.json")"
KEY="$(node -p 'require(process.argv[1]).key' "$D/intake.json")"
git -C "$REPO" worktree add -f -b "bughunt/$KEY" "$D/fix" "$HEAD_SHA"   # --fix; -f: one that someone deleted is still registered
git -C "$REPO" worktree add -f --detach "$D/fix" "$HEAD_SHA"            # --propose
```

- **When it already exists.** If `$D/fix` exists, or (for `--fix`) the
  branch `bughunt/$KEY` does, an earlier run left them. Stop, and tell the
  human what is there:
  `git -C "$D/fix" log --oneline "$HEAD_SHA"..HEAD`.
  Give them the commands to clear it when they have reviewed it:
  `git -C "$REPO" worktree remove --force "$D/fix"` and
  `git -C "$REPO" branch -D "bughunt/$KEY"`. Never remove either yourself.
  After that, findings left `unresolved` are tried again. A fix that was
  verified on the removed branch is taken back by the next recheck, because no
  kept branch holds it any more.
- **At launch.** Tell the human:
  - each repair attempt runs the repo's suite in the sandbox, up to 2 attempts
    per bug;
  - one check has 9 minutes in all, so a suite that takes more than about 4
    minutes leaves the finding blocked, for a human.

## 2. Prepare the run

```bash
node "$CONFIG/skills/bughunt/intake.mjs" graph-input "$D"
node "$CONFIG/skills/workflow-state/run-script.mjs" INJECTED_INPUT "$D/input.json" "$CONFIG/workflows/bughunt-flow.js" "$D/run.js"
```

- **Earlier findings.** The first command carries the earlier findings in the
  ledger, if there is one, so a re-run keeps their ids.
- **Failures.** If the first command does not print `GRAPH INPUT: OK`, report
  it and stop; never overwrite it. If the second command's output does not
  start with `run-script: wrote`, report it and stop.

## 3. Run the graph

Before launching, tell the human:
- which lenses intake routed (`lenses=` on the `INTAKE: OK` line);
- that reproduction tests run code from the change. They run only on Linux with
  user namespaces; elsewhere (macOS too) none is run and those findings stay
  unverified. Each runs in a fresh export of its commit, with only an allowlist
  of the environment (no credentials), a timeout, no outside network (loopback
  stays up) and a process namespace that dies with the run. It can write only in
  that export, its evidence folder and a private temporary folder; what it writes
  in your settings and caches is gone when it ends. Where Linux
  refuses the read-only mounts, it still runs, can write any file your user can,
  and the output has a line that starts with `FILES: not limited`; repeat that
  line in your report. On every host it can read any file your user can, so run
  `/bughunt` only on changes you are willing to execute locally.

Note the start time first: `STARTED="$(date -u +%FT%TZ)"`. Then call the
Workflow tool with `scriptPath` set to the absolute path that `run-script.mjs`
printed, and these args:
`{"repo": "<REPO>", "tree": "<D>/tree", "configDir": "<CONFIG expanded>", "stateDir": "<D>", "mode": "<discover | propose | fix>"}`.
- **`--fix`:** also pass `"fixBranch": "bughunt/<KEY>"`.
- **`--approve`:** also pass `"approve": ["F3", "F5"]`.
Do not pass the intake or the findings in args; the run script carries them.

The workflow runs in the background and notifies you when it completes. Wait
for that notification. Never use ScheduleWakeup or sleep to wait for it: a
benchmark session once scheduled a 30-minute wakeup for a hunt that finished
in 3 minutes.

If the run reports an agent type that is not found, the hunt agents are not
installed in this session. Tell the human to run `./install.sh` in their
PandaStack checkout and restart Claude Code, then stop.

## 4. Save and report

1. Write the returned ledger, as JSON, to `$D/result.json`.
2. Save it, checking each quote against the code:
   `node "$CONFIG/skills/findings/findings.mjs" save "$D/ledger.json" "$D/intake.json" "$D/result.json" --repo "$D/tree" --started "$STARTED"`.
   It must print `FINDINGS: SAVED`; otherwise report the error.
3. Re-run every reproduction the ledger relies on, and correct the ledger to
   what the runs show:
   `node "$CONFIG/skills/bughunt/evidence.mjs" recheck "$D"`.
   - Run it with the Bash tool's timeout at 600000 ms. Each finding can take two
     test runs.
   - It writes the ledger after each finding. If it is cut off anyway, run it
     again before the report.
   - The last line is `RECHECK: PASS` (the runs agree with the graph) or
     `RECHECK: CORRECTED <n>`.
   - When it corrected anything, list each `corrected` line for the human. A
     correction means the graph's runner transcribed a result the rerun did not
     reproduce.
4. Print the report:
   `node "$CONFIG/skills/findings/findings.mjs" report "$D/ledger.json" "$D/evidence"`.
   Show it to the human as it is. Then add, in your own words:
   - the disposition;
   - every lens that was skipped or not covered;
   - which findings are **reproduced** (a test proved them), which are
     confirmed by reading only (static evidence), and which are contested.
5. If the run ended with `escalate`, quote its `reason`. The save kept the
   earlier findings as they were; nothing from the stopped run replaced them.
6. **`--propose`:** show the proposed commits and their diff:
   - `git -C "$D/fix" log --oneline "$HEAD_SHA"..HEAD`;
   - `git -C "$D/fix" diff "$HEAD_SHA"..HEAD`.

   Say that no independent verifier reviewed them.
7. **`--fix`:** name the branch `bughunt/<KEY>` and its commits (same `log`
   command). Each verified fix is one commit with its regression test.
   - Say that nothing was merged or pushed.
   - Give the human's options: review the branch, cherry-pick the commits onto
     their own branch, or push it and open a PR themselves.
   - List every unresolved finding with its last feedback.
8. **`--draft-pr`** (only with `--fix`, and only when `bughunt/<KEY>` has
   commits). First resolve the base, before asking anything:
   - **The base:** the PR's head branch (`gh pr view <n> --json headRefName -q .headRefName`)
     for a PR target, or the hunted branch for a `--branch` target. A range or
     a detached HEAD has none: say `--draft-pr` does not apply, and stop.
   - **On origin:** check `git -C "$REPO" ls-remote --exit-code origin <base>`.
     If it fails (a local-only branch, or a PR from a fork), say the draft PR
     cannot open there, and push nothing.

   This is the one outward step, so then ask the human with AskUserQuestion,
   naming exactly what happens:
   - pushing `bughunt/<KEY>` to `origin`;
   - opening a draft PR from it into the reviewed branch (the PR's head branch,
     or the branch you hunted), titled `bughunt: fixes for <label>`, with the
     report as its body.

   Only on a yes, with the literal repo path and key written in (the review
   gate reads a command before the shell expands it, so it refuses `$REPO` and
   `$KEY`):
   `git -C <repo path> push -u origin bughunt/<KEY>`, then
   `gh pr create --draft --base <reviewed branch> --head bughunt/<KEY> --title "bughunt: fixes for <label>" --body-file <state dir>/report.md`
   (write the report there first). Give the human the URL. Never merge it, and
   never push anything else. On anything but a yes, push nothing and say so.
9. **Last, after every hunt:** `node "$CONFIG/skills/bughunt/checkouts.mjs" "$D"`.
   It removes `$D/tree` when nothing in it could be lost; every record stays.
   Relay its `note:` line. Never remove the checkout another way.

Never edit the branch under review, merge, or post a comment, and never push,
except the one `--draft-pr` push the human approves in step 8. The only commits
are the repairs in `$D/fix`, made by `evidence.mjs`. The report, the
reproduction tests (under `$D/repro/`), and the fix worktree stay local until
the human decides what to do with them.

## 5. Fill the lenses and tests left to Claude (`--fill`)

`--fill` hunts only the lenses a Codex hunt left to Claude, by configuration or because
Codex declined them, at its head
and merge-base, in a state dir and ledger of its own; `review-status.mjs` reads
both ledgers together. Never edit either to fit the other. Fills are discover runs.
With `reproduce` among the lenses, the fill also writes the tests the hunt left open. It
keeps the hunt's finding ids, and a finding is settled only by section 4's recheck in `$F`.

1. Take the key, head, merge-base and lenses from the Codex CLI's `HUNT: awaiting`
   line. Check the locks as for any manual hunt. From the same checkout, run
   intake on the target the Codex hunt used (none for a plain `native-cli.mjs`
   run) with `--base <merge-base>`. If the `INTAKE: OK` key is not the awaiting
   line's key, report it and stop.
2. Instead of section 2's first command, run
   `node "$CONFIG/skills/bughunt/intake.mjs" graph-input "$D" --fill <lenses> --provider claude`.
   On `GRAPH INPUT: FAIL`, report it and stop. Otherwise set `F` to the path its
   `FILL STATE:` line prints.
3. Run sections 2 (the run-script command only), 3 and 4 with `"mode": "discover"`
   and `$F` in place of `$D`, except every `$D/tree` (the graph's `tree`, `save --repo`)
   and section 4's last command, which takes `"$D" "$F"`.
4. The fill's own disposition covers only its lenses: report the hunt's result from
   `node "$CONFIG/skills/bughunt/review-status.mjs" status --repo <repo> --head <head> --base <merge-base>`.

`graph-input --fill` records the fill first: a lens never goes to the same provider at
the same head twice. Never relaunch a fill's `run.js`. When a fill stops, report what
stays open: a new full hunt covers it, on any provider that has not declined the step there.

## Error recovery

| Failure | Fix |
|---|---|
| `INTAKE: FAIL ... is being removed ...` | Nothing is wrong with the target: an earlier hunt of this branch is cleaning up. Run the same intake again in a moment. |
| `INTAKE: FAIL <reason>`, any other | Report the reason and stop. Fix the target (PR number, branch, range or `--base` ref) before running intake again. |
| `native-hunt.lock` in the git common dir, or `native.lock` in the target state | Another provider owns retained work there: stop before intake, and never remove an unknown lock. |
| `intake.mjs graph-input` fails because the ledger is unsound | Report it and stop; never overwrite the ledger. |
| `GRAPH INPUT: FAIL a fill run cannot start: <reason>` | The saved hunt does not admit this fill (another head or merge-base, lenses not all left to Claude, a fill already saved or started): stop; never edit a ledger to make it fit. |
| `run-script: FAIL <why>` (no `run-script: wrote` line) | Report the line and stop; nothing was written. |
| The workflow reports an agent type that is not found | The hunt agents are not installed in this session: tell the human to run `./install.sh` in their PandaStack checkout and restart Claude Code, then stop. |
| `findings.mjs save` prints no `FINDINGS: SAVED` line | Report its error; print no report from an unsaved ledger. |
| `RECHECK: CORRECTED <n>` | List each `corrected` line for the human: the graph's runner transcribed a result the rerun did not reproduce, and the ledger now holds the rerun's result. |
| `evidence.mjs recheck` is cut off by the Bash timeout | It writes the ledger after each finding: run the same recheck command again (timeout 600000 ms) before the report. |
| `$D/fix` or the branch `bughunt/<key>` already exists | An earlier run left them: stop, show their commits (`log --oneline "$HEAD_SHA"..HEAD` in `$D/fix`), and give the human the removal commands from section 1b; never remove them yourself. |
| Codex: `native-cli.mjs` exits nonzero (12: not a pass) | Not a passing review: read the printed ledger and `review-status.mjs status` before any publication. |
