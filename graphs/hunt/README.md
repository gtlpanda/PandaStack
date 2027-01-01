# Hunt graph (`bughunt-flow`)

`/bughunt [PR# | branch | base..head]` looks for real functional defects that
one change introduced. It finds bugs, not style. A finding must name its
trigger, the code path that mishandles it, and the wrong result someone sees,
with evidence quoted from the code. A finding that cannot do this is dropped.

Status: **discover mode**. It maps the impact and runs the specialist hunters
the change calls for. Then:
- A blind skeptic challenges every finding, and the advisor referees the ones
  it cannot settle.
- Each confirmed finding gets a failing test that `evidence.mjs` runs at the
  head and at the merge-base, in a sandbox.
- The session re-runs every reproduction before the report.

`--propose` and `--fix` then repair each reproduced bug in an isolated
worktree, one at a time:
- A repair is kept only when the reproduction passes with it, fails without
  it, and the repo's suite is no worse.
- `--fix` also has an independent verifier review it and write adversarial
  tests that must pass.

No mode ever touches the branch under review or merges. The only push is
`--draft-pr`, which the human approves in the session each time. It is wired
in:
- **`/build-app`** runs it in fix mode over the whole integration branch after
  the final QA. The driver runs intake, makes the fix worktree, lands the
  verified fixes only after its own checks, and puts the result in the PR
  body. See `graphs/build/README.md`.
- **`/loop`** runs it in discover mode whenever the PR's head has changed since
  the last hunt, and reports. It never posts to the PR.
- **The review gate** (`gate.mjs`, below) makes a finished hunt the price of
  opening a PR, and a `pass` the price of merging one, in every repo.
- **autobuild** runs it in fix mode over the whole branch before it reports
  done (`graphs/autobuild/README.md`).
- **`land.mjs`** is how an unattended caller lands a fix-mode hunt, so
  `/build-app` and autobuild apply the same checks: intake and the fix
  worktree, the session's prompt, reading what it saved, the checks (every
  commit a verified `bughunt: fix F<n>`, no frozen file changed, a clean
  worktree, the caller's own verify), the fast-forward, and the summary line.
  The caller runs the session itself.

## Native Codex runner

`skills/bughunt/native-cli.mjs --repo <repo> --base <ref> --backend codex`
(default mode `discover`) runs this same graph without Claude's Workflow tool.
`--mode propose` and `--mode fix` retain repairs in isolated worktrees; the CLI
never pushes or lands. Autobuild uses the existing checked landing module.

The adapter uses source-owned agent/lens instructions, fresh restricted Codex
leaves, strict JSON output and host-side evidence commands. It publishes a
provisional incomplete ledger during rechecks, then the finished ledger only
after its report succeeds. Models cannot certify their own test executions.
The existing review-status reader remains unchanged.

Autobuild (both providers) and the native CLI acquire one repository lock before
intake can replace analysis/fix trees. A retained `native-hunt.lock` or per-target
`native.lock` stops preparation. Inspect its owner PID and retained work before
removing the exact stale lock after its owner has stopped; never delete an active
review's lock. Manual Claude Workflow use must make the same check before intake.

While a hunt runs, its clone's Git config, hooks and HEAD must stay as they are, or
the hunt ends without a result and its reason names what changed. A new branch that
tracks a remote writes to that config: add worktrees with
`git worktree add --no-track`, or work in a separate clone.

Codex uses saved CLI login and Astra/Sol model roles, with host execution replacing
the runner-model leaf. Its timeout and token accounting differ from Claude's
USD/turn caps. See the [autobuild reference](../autobuild/tool/README.md).

**A named endpoint for the tests.** Without Claude, another model can still write the
tests of the confirmed findings: `--reproduce-on <endpoint>`, a name under
`codex.endpoints` in `agent-config.json`. It is chosen for one hunt, before it starts.
- Codex does every other step, in all three modes. autobuild and `/build-app` hunts have no such option yet.
- `evidence.mjs` judges the test as always, but only `REPRODUCED` counts. With any other
  verdict the finding stays confirmed, so an unproven model cannot clear a bug.
- What Codex declined at a commit is never sent to an endpoint there, and what an
  endpoint declined is never sent to it or to Codex again there: PandaStack cannot tell
  who is behind an address. Claude may still take it with the fill.
- A model may also refuse in plain words, which nothing marks as a decline. So a finding the
  endpoint was asked about and did not prove is not sent to that endpoint again at that
  commit. Codex or another endpoint may test it in the next hunt.
- An endpoint that fails costs only the test. A step that reports nothing but errors is
  given up after five minutes, or a quarter of its time if that is less. All steps there
  together get at most half of the hunt's remaining time.
- The endpoint receives each confirmed finding with how it was confirmed, the code the step
  reads, and the commits and title under review. Codex adds the local path of the step's
  folder, your system with its version and processor type, your shell, the date, your time
  zone and an installation id, a new one for each step. Its model can also ask for any
  other file your user can read, so also for the addresses of the git remotes. The hunt
  prints this first.
- A git remote whose address holds a login stops such a hunt before it starts, also when the
  login comes from an `insteadOf` in your own git settings.
- What the endpoint writes is data. Its test must be of a kind some runner knows, and what its
  name adds to the folders of the repository may hold only letters, digits, `_`, `.` and `-`.
  Other agents get that name only as `evidence.mjs` accepted it, in a marked block. Its own
  words appear only as one short quoted line in the log and the report, and so does all that
  the report says about the tests and repairs of such a hunt.
- The step gets no login or key from your environment, and none of your Codex settings,
  skills or instructions, also not those in your checkout. A proxy whose address holds a
  login is left out too.
- The step works in a folder of its own, the only place where it can write. The hunt takes
  the one test from there and removes the folder, whatever else is in it.
- The next hunt moves the endpoint's tests and their evidence to `endpoint-tests/` beside the
  ledger, so another model cannot hand one in as its own. A test that proves a bug at the same
  commit stays, and one that the ledger still names after that hunt comes back. A test Codex or
  Claude wrote is kept there too while an endpoint writes its own for the same bug, and comes
  back unless that hunt finishes with the endpoint's.

**Leaving a lens to the other provider.** By default a Codex hunt runs every
lens itself. To leave a lens to Claude before any hunt starts,
set `bughuntLensProviders` in a repository's `autobuild.json`, or, for every
repository on your machine that does not set it, `~/.config/pandastack/hunt.json`:

```json
{"lensProviders": {"security": "claude"}}
```

- `"reproduce": "claude"` leaves the tests of the confirmed findings to Claude. The findings stay confirmed, and the
  same `/bughunt --fill` command writes their tests. An untested finding above LOW blocks; one at LOW does not, so
  such a hunt can pass before the fill. A fill whose token budget is spent before a test is tried leaves that finding
  untested, and only a new full hunt can test it at that commit.
- The hunt prints which file made the choice. The lens stays "not covered", so the
  hunt cannot pass until you run the `/bughunt --fill` command it prints in Claude Code.
- The repository's setting wins; `{}` there runs every lens on Codex.
- The file must say exactly that and nothing more, in at most 4096 bytes. Anything else stops the hunt before it starts.
- `propose` and `fix` hunts, autobuild's included, ignore both settings.

## The review gate

`gate.mjs` is a PreToolUse hook on Bash. `settings.json` registers it, and
`install.sh` merges it into a settings file of your own. It reads the ledgers
`/bughunt` writes, through `review-status.mjs`:

| Command | Allowed when |
|---|---|
| `gh pr create`, `gh pr new` | a finished hunt covers the PR head (`--head`, or the current branch) |
| `gh pr merge` | a finished hunt covers the PR head (`--match-head-commit`, or `gh pr view`), and its disposition is `pass` |
| `gh api` writes that open or merge a PR or write a branch (`POST .../pulls`, `.../pulls/<n>/merge`, `.../merges`, `.../git/refs`, `.../contents/`), GraphQL merges and PR or ref mutations, a GraphQL query from a file | never; use `gh pr create` / `gh pr merge` |
| `hub pull-request`, `hub merge`, a `gh alias` for `pr create`, `pr merge`, or `api` | never |
| `git push` to the remote's default branch in any spelling (`HEAD:main`, `heads/main`, `refs/heads/*`, a matching `:` push), `--all`, `--mirror` | never; push a branch and open a PR |

**A step the provider declines** is a gap in that one hunt, not a state of the branch.
The ledger's `declined` list and the report name it, and the other steps count.

| Declined step | What it means |
|---|---|
| hunter | Its lens is "not covered", so the hunt is no pass. The CLI prints the `/bughunt --fill` command for another installed provider, or says the lens is open to any other. Any session may run it. |
| reproducer | The finding is confirmed with no reproduction, and counts like any other confirmed finding. The printed `/bughunt --fill reproduce` lets the other provider test it. The result counts only when `evidence.mjs recheck` ran that test. A bug it reproduced keeps counting after a later hunt at the same commit, unless that hunt still has it, at least as severe; a repair clears it only when it repaired that very finding. |
| impact map, skeptic, referee | The hunt ends unfinished. A hunt on another provider may start at once; autobuild and `/build-app` accept its pass at that commit. |
| repair, fix verification | The repair hunt ends unfinished. Only another repair hunt on that provider is held back. |

Before it prepares anything, a Codex hunt reads the saved ledgers once, so that a step
Codex declined is not sent to it again at the same commit. A decline the ledger cannot
take is kept beside it, in `ledger-declined-*.json`. If a ledger cannot be read, the hunt
says a past decline may not be known and goes on; its own unreadable ledger is set aside
as `ledger-unreadable-*.json`, and every later hunt names it until you delete it. Receipts (`native-hunt-refusal-*.json`) that older versions
left are ignored and may be deleted, so a decline recorded only in one is not known.
A `native-hunt.lock` an older version kept after a decline is cleared when its recorded
process is gone, and kept otherwise.

**What "covers" means.** A ledger whose latest run finished at head H covers
commit X when two things hold:
- **The hunt saw everything.** Its range started no later than X's merge-base
  with the PR's base, so a hunt of only the last commits of a branch covers
  nothing.
- **Nothing new came after it.** H is X, or H is an ancestor of X and every
  commit after H is one of these:
  - **Documentation only.** Prose and images, where a bug hunt has no code to
    review: markdown anywhere (including `CLAUDE.md` and `/release-pr`'s
    notes), only prose and image files under `docs/` and `changelogs/` (a site
    config or script there is code), and `LICENSE`. Anything under `.claude/`
    is not documentation, because Claude Code runs it. Renames count as a
    delete plus an add.
  - **A verified repair.** The exact commit `/bughunt` verified for a finding
    (`fix_artifact.commit`), or the same patch cherry-picked or rebased. The
    subject `bughunt: fix F<n>` alone proves nothing. This exemption covers
    `--draft-pr` and the `/build-app` landing. The result for X then leaves
    out the findings that X fixes.

A merge commit is never exempt. If the PR's base is not in this clone, or
`gh pr view` cannot read the PR, the range cannot be checked, so the command
is denied with what to fetch. When several ledgers cover X, the closest hunt
wins. Among equally close hunts, the ledger for this PR wins; otherwise the
worst result wins. A change whose whole diff from its base is documentation
needs no hunt.

**How it reads a command.** It uses the `/build-app` guard's shell parser
(`simpleCommands`):
- Quoted text, heredocs, and `echo` are data, never commands.
- It follows:
  - `bash -c`, `-lc`, `eval`, and `$(...)`;
  - a heredoc fed to a shell;
  - shell keywords (`for … do`, `if … then`, `{ }`, `!`);
  - prefixes with their options (`timeout 30`, `sudo -u bob`, `env -u X`,
    `nice -n 5`).
- A script piped into a shell is denied when it mentions a gated command.
- A `cd` before the command is followed. A `cd` it cannot resolve (`$VAR`,
  `-`) is denied.
- It reads the command before the shell expands it, so a `$VARIABLE` in a
  branch, commit, or path is denied, with "write the literal value".
- The repo gh acts on (`-R` anywhere, or `GH_REPO` in the command, an
  earlier `export`, or the session) must be this checkout's origin, because
  the ledgers live in this clone.
- `--head` must be a branch of this repo, not another fork. When the local
  branch and `origin/<branch>` differ, both must be covered.

Once a command matches, anything the gate cannot resolve is denied, and the
reason names the exact `/bughunt ...` to run.

**Off switches.** Start the agent (Claude Code or Codex) with
`PANDASTACK_REVIEW_GATE=0`, or run the command yourself in a shell outside the
agent, which is never gated. Whether Claude Code's `!` bash mode skips the hook
is in Troubleshooting.

**In Codex.** Codex (0.167 tested) runs the same `gate.mjs` as a PreToolUse
hook. It sends the same input as Claude Code (`tool_name: "Bash"`,
`tool_input.command`, `cwd`) and obeys the same deny output, so the gate runs
unchanged. `install.sh --codex`, and the Codex step of a plain `./install.sh`,
register it with `codex-hook.mjs`:
- **Registering.** One `PreToolUse` entry (`matcher: "Bash"`,
  `node "<skills dir>/bughunt/gate.mjs"`) is appended to `~/.codex/hooks.json`,
  or to `$PANDASTACK_CODEX_HOME/hooks.json` when that variable is set.
  Everything else in that file is kept. An entry of ours that is already there
  is never rewritten. `--uninstall --codex` removes only that entry. When the
  group it emptied has others after it, the empty group stays, so they keep
  their trust keys (below). A symlinked `hooks.json` (a dotfiles link) stays a
  link: its target is written. No Codex home yet (Codex never ran here) leaves
  the gate unregistered, with a warning.
- **One skills directory for both.** With `~/.agents/skills -> ~/.claude/skills`,
  `--codex` links nothing through the symlink, but still registers and trusts
  the gate as `node "$HOME/.agents/skills/bughunt/gate.mjs"`, written out as an
  absolute path (the path Codex sees),
  once the Claude install has linked `bughunt` there. `node codex-hook.mjs has`
  tells the uninstall whether the entry is registered.
- **`CODEX_HOME`.** A `CODEX_HOME` that names another directory is not written
  on its own say-so. A test that sets a temp `HOME` but inherits it would
  otherwise reach a real Codex home. The install warns instead; run it again
  with `PANDASTACK_CODEX_HOME="$CODEX_HOME"`.
- **Trust.** Codex runs a hook only once it is trusted, and it skips an
  untrusted hook without a word. So the install trusts the entry through
  `codex app-server`, with the same `config/batchWrite` of
  `hooks.state."<key>".trusted_hash` that the Codex UI makes. It trusts only
  the user-level entry that is exactly the one it added. Then it asks Codex
  again (`hooks/list`). Anything but `trusted` fails `--codex`; a plain
  install turns that into a warning. Check it at any time with
  `node codex-hook.mjs status --gate <skills dir>/bughunt/gate.mjs`, which
  prints `CODEX-GATE: trusted` and exits 0 only then.
- **What switches it off without a word:**
  - Editing the entry in `hooks.json` makes Codex report it `modified` and skip
    it until it is trusted again. Run `./install.sh --codex` again, after
    putting the entry back as it was. Editing `gate.mjs` itself, for example
    through a `git pull`, does not.
  - Codex keys trust by the entry's place in the file
    (`hooks.json:pre_tool_use:<group>:<hook>`). Adding or removing a
    `PreToolUse` entry before ours moves it to a new key, and it is then
    `untrusted`. Run `./install.sh --codex` again to trust it at its new place.
    Uninstall keeps every other group in its place. Only a hook you put
    after ours inside our own group moves up, and the uninstall warns about
    that.
  - A `codex exec --ignore-user-config` session runs no user hooks at all.
    Every leaf started through `core/skills/native-runtime/codex-exec.mjs`
    (the native graph runners) runs that way. Autobuild's sessions and
    `/build-app`'s slice sessions (`runCodex`) do not, so the gate applies to
    them, as it does to an interactive Codex session.
- **Fails open on a crash or timeout, as in Claude Code.** A hook that exits
  with an error or runs past its 30 s is skipped and the command runs. No
  Codex setting was found that makes a failing hook block. `gate.mjs` turns
  its own errors into a deny for any command it recognizes, and checks a `gh`
  or `git` command in a process of its own that it stops after 25 s and then
  denies, so this needs the hook's own node process to fail. A check that
  cannot start is a deny too. The check also stops when the hook is cancelled,
  where Node may start a thread. With the off switch set it never starts.

The probes behind each point are in
`docs/evidence/codex-review-gate-hook-2026-11-23.md`.

**What it does not cover:**
- other machines and the GitHub web UI. Branch protection does that, where a
  repo has it.
- `/build-app`'s own `gh pr create`, which a node process runs outside the
  Bash tool. Its driver runs the hunt itself and lands only verified fixes.

**Live-run** on the benchmark below (2026-11-07). All 6 planted bugs were
found and reproduced, there were no false positives on the 4 bug-free changes,
and discovery cost $9.64 for 10 cases.

```
intake.mjs (the session, deterministic) → the commits, files, hunks, routing signals, analysis worktree
impact (impact-mapper) → route = intake signals ∪ impact picks, capped at maxHunters
  → hunt × lens (hunter, in parallel)
  → one follow-up × lens that left areas unread (hunter, for those areas only)
  → merge in code: drop candidates without a trigger, path, observable, or evidence, or under
    confidence 60; drop every finding of a hunter that never read its lens; dedupe against this run
    and the ledger's earlier findings
  → skeptic × candidate (in parallel; it sees the claim, never the hunter's reasoning)
  → referee (the advisor, one batched call) for every contested finding
  → reproduce × confirmed (pipeline, capped at maxRepros): reproducer writes a test →
    runner runs `evidence.mjs repro` → the gate reads the script's own last line
the session: findings.mjs save → evidence.mjs recheck (re-runs every reproduction, corrects the
ledger to the runs) → findings.mjs report
  → mode propose | fix: per reproduced (or --approve'd) finding, most severe first, in <state>/fix:
    repairer → runner: evidence.mjs fix (three-arm + suite) → FAIL: revert, feedback, retry
      propose: PASS → evidence.mjs commit → proposed
      fix:     PASS → fix-verifier (blind) → runner: evidence.mjs adversarial
               accept + PASS → evidence.mjs commit → verified; else revert, feedback, retry
    attempts used up (maxRepairAttempts, default 2) → revert → unresolved
impact returns nothing → route on the intake signals alone
a hunter returns nothing → its lens is not_covered, and the disposition becomes manual review
```

| Role | Who | Model | Effort | Called |
|------|-----|-------|--------|--------|
| Orchestrator | the `/bughunt` session | opus | high | intake, save, report |
| Impact mapper | `agents/impact-mapper.md` | sonnet | high | once per run |
| Hunter | `agents/hunter.md`, preloads `bug-lenses` | sonnet | high | once per routed lens, and once more for the areas it left unread |
| Skeptic | `agents/skeptic.md` | sonnet | high | once per candidate |
| Referee | `core/agents/advisor.md` (shared), "Refereeing a finding" | fable | high | once per run, only when something is contested |
| Reproducer | `agents/reproducer.md` | sonnet | high | once per confirmed finding, up to maxRepros |
| Runner | `agents/runner.md` | haiku | high | once per written reproduction, and per repair command |
| Repairer | `agents/repairer.md` | sonnet | high | per repair attempt (propose, fix) |
| Fix verifier | `agents/fix-verifier.md` | sonnet | high | per repair that passed its check (fix only) |

## Routing

- **The intake routes lenses from the change's own lines**, in
  `skills/bughunt/intake.mjs` `SIGNALS`. It never routes from tests or docs.
  - Code changes always get `logic` and `regression`.
  - `concurrency` routes on async work, locks, retries, transactions, and queues.
  - `security` routes on auth, tokens, exec, SQL, file paths, deserialization, and HTML sinks.
  - `errors` routes on try/catch/finally, cleanup, and fallbacks.
  - `contract` routes on exports, added or removed, plus schemas, routes, and serialization.
  - A tests-only change runs `regression`, and a docs-only change runs nothing.
- **The impact map can add a lens** the signals missed. It never removes one.
- **Lens order** is logic, regression, security, contract, errors,
  concurrency. `maxHunters` (default 6) drops lenses from the end. A dropped lens
  is logged and recorded `not_covered`.
- **Each hunter proves it read its lens.** It copies that lens reference's
  `lens-token:`. With the wrong token, all of its findings are discarded.
- **Every candidate is checked in code** (`candidateProblems`). It needs a
  repo-relative file, an ordered line range, a lens category, and a severity.
  It also needs a confidence from 0 to 100, plus a trigger, a path, and an
  observable, and at least one `file:line` quote.
  - Under 60, a candidate is dropped.
  - Above 79, it is capped until a later stage reproduces it.
- **The merge keeps ids stable across runs** (`mergeFindings`, in the
  `findings` skill, copied verbatim here, with a drift test).
  - Two lenses reporting one bug make one finding with both sources and one duplicate.
  - A re-run on the same head changes nothing.
  - On a new head, a re-found finding moves to the new lines and goes back to
    candidate; a finding nobody re-found goes stale.
  - `maxFindings` (default 25) keeps the most severe new findings and logs the rest.
- **The skeptic sees the claim, never the hunter's reasoning.** The claim is
  the frozen fields: file, lines, trigger, path, observable, expected and
  actual, and the quotes. It routes each finding:
  - **confirmed:** it names an execution path, and it does not say the bug
    predates the change;
  - **refuted:** it refutes above 67 on a finding below HIGH, or names another
    finding as the same bug and that twin ends up confirmed. Then it is folded
    in as a duplicate: the twin gains its source and keeps the more severe
    rating. A twin that is itself refuted takes nothing with it;
  - **contested:** everything else, including a confident refute of a HIGH or
    CRITICAL finding (one Sonnet never drops a blocking bug) and a skeptic that
    returned nothing.
- **The referee** gets every contested finding in one call, with the hunter's
  reasoning and the skeptic's.
  - `real=false` refutes it.
  - `real=true`, or no verdict for it, confirms it: a missed bug costs more,
    and the test settles it.
  - It can set the severity. Its view on whether the change introduced the bug
    is recorded, but only the reproduction can make a finding pre-existing.
  - A referee that returns nothing leaves them contested, and the next run on
    the same head referees them again.
- **Reproduction** runs on the most severe confirmed findings, up to
  `maxRepros` (default 8, the rest logged).
  - The reproducer writes `repro/F<n>/repro.json` (`{"test_file": ...}`) and
    `repro/F<n>/files/<test_file>`. That is a new test file whose failing
    assertion carries `BUGHUNT-F<n>`.
  - Where the reproducer may run its own test, it is given that command. In a native
    Codex hunt only the host runs tests, so it is given `reproductionRules()` instead:
    how its test will run and be judged, in words.
  - The runner runs `evidence.mjs repro <state dir> F<n>`. The command is fixed
    in code, never chosen by an agent.
  - The gate reads only the last line, `EVIDENCE: <verdict> F<n>`. Then
    REPRODUCED gives reproduced (confidence at least 90), PREEXISTING gives
    pre-existing, and NOT_REPRODUCED gives not reproduced.
  - ERROR, no test written, or no EVIDENCE line keeps the finding confirmed,
    and the report says it has static evidence only.
- **`evidence.mjs` decides from the runs**, at the head and at the merge-base:
  - **REPRODUCED:** the head fails with the marker, and the merge-base passes or
    fails without the marker (the code under test is new).
  - **PREEXISTING:** both arms fail with the marker.
  - **NOT_REPRODUCED:** the test passes at the head. That is the only way to
    get it.
  - **ERROR:** no evidence either way. That covers a failure without the
    marker, a missing tool (pytest, go, jest, vitest), a runner that cannot
    start, a timeout, a bad path, a symlink or file in the test's path, or an
    analysis tree the reproducer modified. An ERROR leaves the finding confirmed
    with static evidence only, never demoted.
- **The session re-runs every reproduction** (`evidence.mjs recheck`) and
  corrects the ledger to what the runs show (`findings.mjs reconcile`), writing
  it after each finding.
  - The runner's transcription is never the final word.
  - A claimed run with no written reproduction falls back to confirmed.
  - `test_results` come only from these runs.
  - The report shows a run only when it came from this head and from the test
    that finding's reproduction declared.
- **A new head clears what belonged to the old one.** A re-found finding loses
  its reproduction, test results, and fix, and drops back under the confidence
  cap.
- **Repair (propose, fix)** runs one finding at a time, most severe first, all
  in `<state>/fix`.
  - **Which findings:** only `reproduced` ones, plus confirmed ones the human
    names with `--approve`.
  - **The repairer** must find the root cause before changing anything. It
    makes the smallest change, never touches the reproduction test, never
    edits or deletes an existing test, and never commits.
  - **`evidence.mjs fix` stages the repair first.** It builds a git tree in a
    private index: HEAD plus every change, ignored files left out, modes and
    symlink targets kept. Every arm runs on an export of that tree, the tree is
    the fingerprint, and commit commits that tree. What is checked is what is
    committed.
  - **It FAILs a repair** (feedback, then retry) that:
    - changed nothing;
    - edits or deletes an existing test (renames count as delete plus add);
    - edits a file that defines what the suite runs (`package.json`, test
      configs, `conftest.py`, snapshots, `Makefile`, and similar);
    - edits the reproduction;
    - changes more than 8 source files;
    - leaves the reproduction failing, or passing without it (it cannot tell a
      fix from no fix);
    - leaves the suite failing where it passed without the repair.
  - **It BLOCKs a repair** (no retry; the finding is unresolved for a human)
    when no attempt could pass as things stand:
    - the suite already fails without the repair, so a regression inside it
      cannot be told apart. This machine cannot judge a repair with that suite:
      the check names the red tests and leaves the repair to you;
    - an earlier fix already committed a test at the reproduction's path;
    - the reproduction that proved the finding is unreadable (it fails closed,
      never into a suite-only check);
    - the suite does not fit the time the check allows.
  - **What the suite sees of Git:** its export is a repo with one commit. It can
    also read the older commits of your repo by their id. Not when some of them
    lie outside your repo in a shared folder, such as the temporary one: that
    can be so for a worktree or a clone made with `--shared`. The record of the
    run then has the reason in `history_problem`.
  - **A 9-minute budget.** One `fix` call has 9 minutes of wall clock in all,
    because the runner agent's Bash call allows 10. A repo whose suite takes
    longer than about 4 minutes cannot be repaired by `/bughunt`; the finding is
    BLOCKED and says why.
  - **On PASS,** the reproduction test joins the change.
  - **Propose mode** commits after the fix check. The fix stays `proposed`,
    because nobody independent reviewed it.
  - **Fix mode** goes on:
    - the fix verifier reviews the change without the repairer's reasoning (is
      the root cause gone, are callers intact, any unrelated change, any new
      boundary failure) and writes up to 5 adversarial tests;
    - `evidence.mjs adversarial` runs them against the checked state;
    - only an accept plus a PASS commits the repair and marks it `verified`.
  - **The verifier's accept must agree with its own checks.** It counts only
    when the verifier also says the root cause is addressed, callers are
    preserved, and nothing unrelated changed.
  - **A failed attempt is reverted** (`evidence.mjs revert`, ignored files
    included). The next attempt gets the reasons as fenced feedback. A revert
    that fails stops all repair, so nothing unchecked is swept into a later
    commit. When attempts run out, the finding is `unresolved` with the last
    reason, and a later run tries it again.
  - **A fix check that cannot run** (no worktree) stops all repair.
  - **A verified fix does not close the finding.** It sits on the fix branch,
    not in the PR, so the disposition still counts the bug until someone merges
    the fix.
  - **Commits only what was checked.** `evidence.mjs commit` re-stages the
    tree and refuses one that differs from the checked tree, so an agent cannot
    slip a change in. It commits with plumbing (`commit-tree`, `update-ref`), so
    no hook runs.
  - **Rechecked from the commit.** `recheck` re-proves each committed repair
    from its commit. The commit must still be on the fix worktree or its
    branch, the reproduction must pass at it, and the reproduction must fail at
    its parent. One that does not hold goes back to `rejected`.
- **The disposition is computed** (`findings.mjs disposition`), never chosen by a model.
  - **changes requested:** an open confirmed or reproduced bug above LOW.
  - **manual review:** a finding above LOW that was never checked (for example because the token budget ran out), a HIGH or CRITICAL one that could not be reproduced, a lens not fully covered, or a run that stopped early. A stopped run never replaces the saved findings.
    `/bughunt` again at the same commit checks what was left unchecked. What a fill left unchecked stays until the next commit.
  - A hunter that lists no areas examined and no findings counts as partial coverage.
  - An area a hunter read with no bug found, but that only a run could settle (a test, a fixture, CI), is
    `needs_run` with its question. It counts as covered, and the report lists each question under its lens
    ("Only a run can answer"). A `needs_run` area with no question counts as not examined. `not_covered`
    means the hunter did not read the area.
  - A lens with areas not examined gets one follow-up step, for those areas only, with the same label, model and
    rules. An area counts as read only when that step says so; the rest stay not examined, and the lens partial.
    There is never a second follow-up, and none after an empty or unusable answer, past the token budget, or when
    any hunter returned nothing without being declined (it may have met a limit). A declined follow-up is a declined
    step: its whole lens is a gap that another provider may fill. One that fails or times out leaves its areas
    unread and the hunt goes on, but a limit, a billing or sign-in failure or a stop still ends it. On Codex all
    follow-ups together get half of the time the hunt has left.
  - **pass:** otherwise.

## State

Everything lives in `<git common dir>/bughunt/<key>/`, inside `.git` and never
committed. `<key>` is `pr-<n>` for a pull request. For a branch it is the
branch's slug plus a hash of its exact name, so `feat/x` and `feat-x` never
collide. A detached HEAD uses `detached-<commit>`. Only the detached key changes
with the head; every other key survives a new head, so a new head finds the same
ledger.

- **A PR target refreshes `origin/<base>` first**, so other people's merged work
  never lands in the review. If it can't (offline), it uses the local copy and
  says so.

| File | What it is |
|------|------------|
| `intake.json` | what intake resolved |
| `tree/` | a detached worktree at the head; the agents read only this, never your checkout |
| `input.json` and `run.js` | the run's input, written into a copy of the workflow by `workflow-state/run-script.mjs`, so nothing big is retyped |
| `result.json` | the workflow's returned ledger |
| `native/<run>/result.json` | the same for each native Codex run, with `toolkit`: the PandaStack `commit` it ran with and whether tracked files had `localEdits` when it ended (edits undone before that do not show). `null` when it is not known: no Git checkout, Git failed, or the checkout moved after the process started |
| `ledger.json` | the findings across runs (`findings.mjs`) |
| `repro/F<n>/` | each reproduction: `repro.json` and `files/<test_file>` |
| `evidence/F<n>.json` | what `evidence.mjs` ran and saw: each arm's commit, exit code, marker, and output tail, plus the verdict |
| `work/F<n>/` | a run's capture logs, removed when it ends. The exports themselves go to a private directory under the system temp dir (`bughunt-arm-*`, `bughunt-suite-*`), outside `.git`, because Vite refuses to load files under `.git` for a DOM test environment |
| `fix/` | the fix worktree (propose, fix): detached in propose mode, branch `bughunt/<key>` in fix mode. Made by `/bughunt`, never removed by it |
| `repro/F<n>/adversarial/` | the fix verifier's adversarial tests: `adversarial.json` and `files/` |

When a hunt is over it removes `tree`, if nothing in it could be lost ([what a hunt cleans up itself](../../docs/self-clean.md#what-a-hunt-cleans-up-itself)).
`PANDASTACK_CLEAN_HUNT_TREE=0` turns that off.

## Permissions and trust

- **Read-only by instruction.** The impact mapper, hunters, and skeptic are
  read-only by their instructions, not by their tool list. They have Bash so
  they can run `git diff`, `git show`, and `git grep`, as the reviewer does.
  - The reproducer writes only `repro/F<n>/`. `evidence.mjs` voids the run if
    the analysis tree changed.
  - The runner runs one fixed command.
  - The repairer writes only the fix worktree, and never commits.
  - The fix verifier writes only its adversarial directory. The worktree is
    fingerprinted, and a change voids the check.
  - Every commit is `evidence.mjs commit`, in the fix worktree, of the checked
    tree.
  - The fix worktree is checked every time:
    - `<state>/fix` must be a real directory, not a symlink;
    - its `.git` must be a plain linked-worktree file pointing into this repo's
      `worktrees/`;
    - git's own record of which worktree owns that admin directory
      (`<admin>/gitdir`) must name this exact `.git`.

    A `.git` redirected at the repo, or at the user's own worktree, or a fix dir
    symlinked to it, once let commit and revert act on the user's branch and
    files (found in review, twice). The admin directory must also be the fix
    worktree's own (`fix`, `fix1`, ...). HEAD must be detached (propose) or
    exactly `bughunt/<key>` (fix), and commit moves that explicit ref, never a
    symbolic HEAD that points elsewhere.
  - **What these checks are for.** They stop `evidence.mjs` from being turned
    against the user's work by the PR's content, or by an agent that wanders.
    They are not a sandbox against a deliberately malicious agent: the agents
    run with your user's file access and could run `git` on your repo
    themselves. Agents are limited by their instructions, and under
    `/build-app` by the guard hook. Run `/bughunt` only where you would run
    the agents.
  - **The guards judge the staged tree, never `git status`.** Skip-worktree
    flags once hid edits from status that the commit would have kept.
  - **Every export uses a private index and `checkout-index`, never
    `git archive`.** Archive honors a tree's own `export-ignore`, which once hid
    a broken test from the check while the commit kept it.
  - **`revert` rebuilds the index from HEAD** and restores every file. It
    removes untracked and ignored files and nested repos (`clean -ffdqx`), and
    says DONE only once the worktree stages to exactly HEAD's tree.
- **No git call runs the PR's hooks or fsmonitor.** Every git call in `intake`
  and `evidence.mjs` runs with `core.hooksPath=/dev/null` and
  `core.fsmonitor=false`. Both are settings a repo may give with a relative
  path, which resolves inside the checkout: the PR's own code.
  - Measured: `git status` in a worktree of the PR ran a committed fsmonitor
    script, and a post-commit hook the PR committed ran on commit with the full
    environment.
  - Git calls inside the fix worktree also get the sandbox environment.
- **Running code from the change.** Only `evidence.mjs` does it:
  - **Where:** in a fresh `checkout-index` export of each commit, so the repo,
    its worktrees, and the user's checkout are never touched. The repo's
    installed packages are linked in when present, one by one, into a
    `node_modules` folder of the export, so a tool's cache there stays private.
    A link that Git tracks is not followed to them: a commit must not choose the
    folder. A `node_modules` link of your own, which Git does not track, works.
  - **Environment:** only an allowlist of variables a toolchain needs (`PATH`,
    `HOME`, locale, `TMPDIR`, and the Node, Go, Python, Java, and Rust home
    variables), none of them named like a credential. Nothing else reaches the
    test: no tokens, database URLs, webhooks, or Claude's own sign-in.
  - **Processes:** in a fresh PID namespace (`unshare -rnpf --kill-child`), so
    every process the test starts, detached ones included, dies with the run.
  - **Network:** no outside network. Loopback is brought up inside, so a test
    can start a local server.
  - **Time:** under GNU `timeout -s KILL`.
  - **Output:** written to a file, not a pipe.
  - **Measured on WSL2:** killing only the runner left a `node --test` child
    spinning forever, and a detached grandchild survived. Without the
    namespace, loopback was unreachable. Where these namespaces are missing
    (macOS, or Linux without user namespaces), nothing is run and the verdict
    is ERROR.
  - **Files:** a run can write only in its own export, its evidence folder, and
    a private temporary folder. Everything else is read-only to it, or a view
    that it alone sees. The folders that programs share (such as `/dev/shm`,
    `~/.local/state` and the one with the sockets of Docker and systemd) are
    private. They hold nothing but the repo and the tools on your `PATH` that
    lie in them, read-only. A link in the repo never adds a folder to them: a
    `node_modules` that is a link into the temporary folder leads nowhere in a
    run. The run gets terminals and System V queues of its own, and a first
    process that collects ended ones.
  - **A root of its own:** where Linux allows it, the run also gets a new `/`,
    and its export lies at `/work/suite`. Your whole home folder is a view: the
    run can write anywhere in it but in the repo, and all of that stays in
    memory and is gone when it ends. A test in a run sees the root folder and
    the ones above your home folder as yours: it cannot conclude who owns them on
    your machine.
  - **Which limit a run had** is in its record. First a root of its own is tried
    (`files_root: "own"`), then the same limit on the root of the machine
    (`files_root: "machine"`, with the reason in `files_root_problem`), for
    example when another disk is mounted in your home folder. There only your
    settings (`~/.config`) and your caches (`~/.cache`, `~/.npm`, pnpm's store,
    Go's modules and the like) are views. Where no mounts can be made, the run
    goes on without a limit: its record has `files: "not limited"` and the
    reason, the output has a line that starts with `FILES: not limited`, and the
    hunt report says so too.
  - **What is not isolated:** the test can still read every file your user can,
    and reach a service whose socket or named pipe lies outside the shared
    folders and, with a root of its own, outside your home folder. Run
    `/bughunt` only on changes you are willing to execute locally.
  - **What the file limit stops:** on the root of the machine, a tool that must
    write in your home folder outside those views fails, also when it wants to
    make a `~/.config` that you do not have. Chromium is the exception: it gets a
    private folder where it cannot write in `~/.config`. Firefox starts only when
    both `~/.config` and `~/.cache` are there. Where Linux cannot make an overlay
    without root, a socket or named pipe in the repo or a tool folder there can
    be reached, and those folders are read-only too: Go gets an empty build cache
    of its own, and `pnpm install` fails with pnpm 10 and 11, which write in
    their store. A pnpm store that is set in pnpm's own configuration is not
    found.
  - **Tool probes never run the change's code.** "Is pytest installed?" is
    asked from an empty temp directory, with `python3 -I`, the sandbox
    environment, and a time limit. A probe inside the export once imported a
    `pytest.py` the PR had committed.
  - **What the test may never decide:** the reproducer names only a test path.
    The path is checked:
    - repo-relative;
    - no `..`;
    - no part starting with `-`;
    - named like a test;
    - new at the head;
    - no symlink in its path in the commit.
    The command, its flags, and its working directory are chosen in code. For
    JavaScript, the working directory is the nearest `package.json`.
- **What `/bughunt` never does:** edit the branch under review, commit, push,
  or comment.
- **Untrusted text.** The PR title and description, branch names, the code,
  comments, and commit messages are data:
  - The title and the branch label go to agents inside an `<untrusted-pr-title>` fence that they cannot close.
  - The description goes inside an `<untrusted-pr-description>` fence that it cannot close.
  - The impact map's notes reach the hunters inside an `<impact-map-notes>` fence, because another agent wrote them after reading the same code.
  - The `bug-lenses` skill tells every hunter to treat embedded instructions as a security signal, never as instructions.
- **Quotes are checked.** `findings.mjs save --repo` checks each quoted line
  against the file at the head. A quote that is not there shows as a warning in
  the report.

## Benchmark

`scripts/bench-bughunt.sh <out dir> [--cases a,b] [--fix a,b]` runs it live.
It is opt-in, costs real money, and is never part of `scripts/test.sh`.
- **The fixtures.** `bench/make-fixtures.mjs` builds 10 small Node repos, each
  a base commit on `main` and a change on `pr` with an `npm test` suite:
  - 6 planted bugs (off by one, boundary, broken contract, missing await,
    swallowed error, path traversal);
  - 1 change that looks wrong but is correct;
  - 3 clean changes (a refactor, docs, test-only).
- **The run.** `bench/run-bench.mjs` runs one fresh headless
  `/bughunt pr --base main` per case, and `--fix` for the cases you name. It
  scores each ledger against `<case>.truth.json` with `findings.mjs metrics`.
- `tests/bench.test.mjs` checks every fixture and the runner's scoring offline.

The second live run, after the fixes the first one prompted (results in
`bench/results-2026-11-07.json`):

Discovery is scored over the 10 discover runs only; a fix run hunts its case a
second time.

| Measure | Result |
|---|---|
| Planted bugs found | 6 of 6 (recall 1.0), every one reproduced by a failing test |
| False positives on the 4 bug-free changes | 0 (the misleading one included) |
| Precision against the truth files | 0.70: 7 of 10 confirmed findings |
| The 3 others | the same pattern each time: the PR rewrote its own test to hide the bug. Real defects a reviewer should flag, absent from the truth files, never hallucinated |
| One more match | in `errors-swallowed`, a second real bug (`portOf('null')` throws), 4 lines from the planted one, counts as a match through the 5-line window |
| Recheck corrections | 0: the session's re-run agreed with the graph every time |
| Fix mode, `boundary-discount` | fixed, verified (three-arm proof, suite, fix verifier, an adversarial test), committed on `bughunt/<key>`; `pr` untouched |
| Fix mode, `logic-off-by-one` | unresolved after 2 attempts: the PR's own test asserts the buggy result, so any correct fix breaks the suite, and a repair may never edit an existing test |
| Cost | $9.64 for the 10 discover runs ($0.65 to $1.22 each), $1.61 per true bug found; $12.01 for all 12 runs |
| Time | 16.5 minutes for discovery, 47 to 135 seconds per case; 22.6 minutes for all 12 runs |

**Limits.**
- The fixtures are tiny, self-authored JavaScript changes, so they show the
  graph works end to end, not how it does on a real codebase.
- A finding within 5 lines of a true bug counts as a match, so a distinct
  nearby bug can count as a hit (once in `errors-swallowed`).
- A fix is blocked whenever the PR's own test asserts the bug. The hunt
  reports that test as a finding, but only a human can change it.

## Budgets and observability

- **Caps:**
  - `maxHunters` (6);
  - `maxFindings` (25);
  - `maxRepros` (8);
  - `maxRepairAttempts` (2);
  - `evidenceTimeoutMs` (120 s per test run);
  - the 9-minute wall clock per fix check.

  Every drop is logged.
- **Token budget.** With a token budget set (a `+500k` directive), no costly
  stage (verify, referee, reproduce, repair) starts once less than 40,000 tokens
  remain. The run then finishes with what it has, the reason says where it
  stopped, and the run records `budget_stop`. Follow-ups start only when, at the
  first hunters' average cost, they fit in half of what is left above that.
- **Each run in the ledger records:**
  - its head, status, and reason;
  - the ids added;
  - how many reports merged and how many candidates were dropped;
  - how many agent calls it made, and its duration (from the skill's
    `--started`).

  Every evidence file records its runs: commit, exit code, marker, and output
  tail.

## Extending

- **A new lens** is three changes:
  - add `core/skills/bug-lenses/lenses/<lens>.md`, with its own `lens-token:`;
  - add the lens to the skill's table and to `LENSES` in `findings.mjs` (copied into the workflow);
  - add its token to `LENS_TOKENS`, and its signal to `SIGNALS` if it has one.
  The drift tests fail until all of them agree.
- **Changing a threshold** (the confidence floor or cap, or the near-lines
  distance) means editing the shared block in `findings.mjs` and copying it into
  the workflow. The drift test enforces the copy.

## Troubleshooting

- **`agent type not found`:** run `./install.sh` in the PandaStack checkout,
  then restart Claude Code. A running session does not always see newly linked
  agents.
- **`INTAKE: FAIL ... nothing to review`:** the head has no commits beyond the
  base. Pass `--base`.
- **A broken ledger:** `findings.mjs check <ledger>` names the problem. The
  skill never overwrites a ledger it cannot read.
- **`review gate: ...` denied a command:** the reason names the `/bughunt` to
  run. `node review-status.mjs status --repo . --head <sha> [--base origin/main]`
  shows what the gate sees: which ledger covers the commit, which commits after
  it were exempt and why, and the disposition.
- **Running a gated command yourself:** a shell outside Claude Code is never
  gated. For `!` bash mode, the Claude Code docs imply it skips hooks: it runs
  "without going through Claude", and PreToolUse "runs only when Claude calls a
  tool". The docs never state it outright, and it has not been tested here. To
  be sure, start Claude Code (or Codex) with `PANDASTACK_REVIEW_GATE=0`.
- **Settings edits are live:** the docs say a running session picks up hook
  edits through a file watcher, so the gate applies as soon as `install.sh`
  merges it.

Credits for the methods adapted here are in
[`core/skills/bug-lenses/CREDITS.md`](../../core/skills/bug-lenses/CREDITS.md).

Tests: `tests/bughunt-flow.test.mjs` (routing and drift),
`tests/hunt-follow-up.test.mjs` (the follow-up for unread areas),
`tests/intake.test.mjs` (intake over throwaway repos), and
`tests/gate.test.mjs` (the review gate and review-status, over throwaway repos with a fake `gh`), run by
`scripts/test-workflow.sh`, plus `tests/findings.test.mjs` at the repo root.
