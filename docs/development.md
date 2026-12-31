# Working on PandaStack

## Layout

```
install.sh  settings.json  CLAUDE.md  loop.md   shared config, linked into ~/.claude/ (CLAUDE.md: the global rules, at most 200 lines)
agent-config.json                               models and concurrency per role, for Claude and Codex (docs/configuration.md)
core/skills/                                    skills and libraries more than one graph uses (verify, native-runtime, findings, backlog, decisions, run-records, papercut, ...)
core/agents/                                    agents more than one graph uses (advisor, checker)
core/bin/                                       statusline.sh (model, effort, directory, branch, worktree, context used)
kit/skills/  kit/agents/  kit/commands/         standalone tools that belong to no graph
graphs/<graph>/agents/                          that graph's agents
graphs/<graph>/workflows/                       that graph's Claude Code workflow script
graphs/<graph>/skills/                          its entry skill (the QA graph has none; loop.md drives it), with any Codex runner beside it
graphs/<graph>/tests/                           that graph's routing tests (*.test.mjs)
graphs/<graph>/README.md                        roles, models, routing
spec/  acceptance/                              contracts and their frozen acceptance tests
scripts/                                        repo checks (test.sh, validate, install/secret/workflow tests)
```

**Names are unique.** Every agent, skill, workflow, command and bin script lands
in one flat `~/.claude/<dir>/`. So each name must be unique across `core/`, `kit/`
and all graphs, and `validate.sh` and `install.sh` both refuse duplicates.

**Adding a graph.**
1. Create `graphs/<name>/` with `agents/`, `workflows/`, `tests/` and a
   `README.md`.
2. Give every agent and workflow a name no other graph uses.
3. Run `scripts/test.sh`.
4. Run `./install.sh`.

## Where state lives

| Piece | In this repo | On your machine | State it keeps |
|---|---|---|---|
| The graphs (blueprint, dev, qa, release, hunt, build, seo, security-audit) | `graphs/<graph>/` | one link per skill, agent and workflow in `~/.claude/` | In each target repo's git dir, never committed: `bughunt/<key>/` (the hunt ledger), `harness-blueprint/`, `harness-build/<app>/`, `harness-dev/`, `harness-loop/`, `harness-release/<pr>/`, and `security-audit/run-<N>/` (an audit run). |
| autobuild | `graphs/autobuild/tool/` (its own history kept) | `~/.local/bin/autobuild`, plus the `/autobuild` skill | In each project: `autobuild.json`, `features.json`, `PROGRESS.md`, `.harness/` and `logs/`. The hunt's control files are in the project's git dir. |
| The kit | `kit/` | one link per skill, agent and command in `~/.claude/` | none |
| The review gate | `graphs/hunt/skills/bughunt/gate.mjs` | a `PreToolUse` hook in `~/.claude/settings.json`, and a trusted hook in Codex's `hooks.json` (`install.sh --codex`) | It reads the hunt ledger. `PANDASTACK_REVIEW_GATE=0` at launch turns it off; that is for a person, never for an agent. |
| The rules | `CLAUDE.md` | `~/.claude/CLAUDE.md` (one link) | At most 200 lines; `validate.sh` pins its rails. |
| Papercuts | `core/skills/papercut/` | the `papercut` skill, for Claude and Codex; `CLAUDE.md` tells agents to use it unprompted | `${PANDASTACK_PAPERCUT_DIR:-${XDG_STATE_HOME:-~/.local/state}/pandastack}/papercuts.jsonl` (0600) holds agents' structured friction reports, secrets redacted and never sent anywhere. `papercut.mjs summary` groups them by tool. |
| Settings | `settings.json` | merged into your own `~/.claude/settings.json` | Your values win; `permissions` is untouched. |
| Status line | `core/bin/statusline.sh` | `~/.claude/bin/statusline.sh` | none |

Run `node scripts/pandastack.mjs problems [--repo PATH]... [--json]` to find repeated problems in saved hunts and
papercuts. Issues seen at least three times are ranked within work lost, agent reports, detours, and failed commands.
File reads in at least 90% of a role's steps with commands are treated as routine. Repeated repo paths sharing the
same Git common directory count once. A Claude ledger without step logs shows “no step records.” A declined step
counts once, from its step log or, without a readable log, from the list the hunt saved. When no step log of that hunt
is left, the total is unknown. While a hunt runs, a step counts only when it was declined or has saved its own valid result, and a line under “Record gaps” says so.
It counts as running while its lock is at most a day old and names a live process, on the machine that runs the hunt.
A failed command is ranked under the program it ran only when its text can be read with certainty. Command substitution,
a program named by a variable, or a launcher such as `timeout` cannot. One line under “Record gaps” counts those.

## How a change reaches `main`

1. **Build and check.** Build the change and run the selected commit checks.
2. **Open the PR.** In full mode, finish `/bughunt` before opening it.
   - **Docs-only changes** need no hunt. Roughly, a change is docs-only when
     every path is Markdown, or a prose or image file under `docs/` or
     `changelogs/`. A merge commit never counts. The exact rule is `isDocPath`
     in `graphs/hunt/skills/bughunt/review-status.mjs`.
   - **PR-first projects:** with the repository's PR-first opt-in,
     `gh pr create --draft` opens the PR while broad review is still pending. No
     review evidence is fabricated.
3. **Run CI and review.** Both run against the exact PR head. Resolve failures
   before merging.
4. **Merge.** An agent's merge needs a hunt disposition of `pass`, enforced by the
   review gate hook.
   - **Updating a branch keeps its hunt only in one case.** That is a merge of the
     base (what `gh pr update-branch` makes) that applies exactly the PR's changes,
     to the same files, with the same objects, where the base touched none of
     those files. `carryOver` in the base's `.pandastack/merge-policy.json` must
     not be `false`. The cost: a base edit anywhere in a PR file, however far from
     the PR's lines, means a new hunt. What a kept hunt has not seen is the new base
     commits and how they interact with the PR; required CI on the new head covers
     that. The rule is `mergeCarry` in `review-status.mjs`. Any exceptional release needs the owner's explicit decision,
   with the remaining evidence gaps disclosed. PR-first is not a merge waiver.

**CI and branch protection** (`.github/workflows/test.yml`). Every PR and push to
`main` runs the full gate: `scripts/test.sh`'s suites as separate steps, plus the
acceptance steps.
- **Shards:** it runs as three parallel `autobuild check --phase full --shard i/3`
  jobs.
- **Site QA fixture:** the `fixture` job runs the live browser controls when
  `graphs/site-qa/**`, the workflow, or the hunt's `evidence.mjs` or `private-files.*`
  changed, and passes without them otherwise.
- **The required check:** `main` requires the `test` check, which passes only when
  all three shards and the `fixture` job pass. The branch must be up to date, and admins are included.

## Concurrent autobuild tests

The per-user loop registry lives under `~/.local/state/pandastack/autobuild/`.
Use `autobuild status --all --json` to inspect it. A sandbox's loop.pid is
local to the container. Use the run ID with `autobuild stop` from the host.

The [Linux integration suite](../graphs/autobuild/tool/README.md#concurrent-sandbox-runs)
uses real rootless Podman pods and simulated provider CLIs. Run it in a
disposable Linux account after preparing the images. It changes the test
account's admission limit and exercises process death. The standard
three-shard gate runs separately.

## Repo checks

```bash
scripts/test.sh           # runs the suites below; ends with TEST: PASS|FAIL
scripts/validate.sh       # JSON valid, frontmatter complete, CLAUDE.md at most 200 lines, every named tool ships here (check-refs.mjs), no secrets, no machine paths
scripts/test-install.sh   # install / re-install / uninstall against a temp HOME
scripts/test-secrets.sh   # proves the scanner and pre-commit hook block real key formats
scripts/test-workflow.sh  # runs every tests/*.test.mjs and graphs/*/tests/*.test.mjs against scripted agents; checks every workflow parses
scripts/test-autobuild.sh # autobuild's suite against fake Claude/Codex CLIs, including gates, reviews and shared hunts
scripts/check-secrets.sh  # the scanner itself (prints "check-secrets: clean" or lists hits); also the pre-commit hook
node scripts/lint-skills.mjs  # SKILL.md rules against scripts/skill-lint-baseline.json (run in CI by tests/lint-skills.test.mjs)
graphs/autobuild/tool/bin/autobuild check --phase full   # the whole gate CI runs, locally
```

**How each script ends.**
- **`test.sh` and `validate.sh`:** with an explicit `TEST:` or `VALIDATE:` line
  that says `PASS` or `FAIL`.
- **The other test scripts:** with a count, for example
  `TEST-INSTALL: N passed, M failed`.

**How `scripts/test-workflow.sh` runs files.** It runs its test files side by side,
one child process per file.
- **Parallelism:** as many at once as `PANDASTACK_TEST_JOBS` (default: the
  machine's available parallelism).
- **Isolation:** each child gets its own `AUTOBUILD_STATE_HOME`.
- **Output:** printed per file in sorted order. Counts are taken when each child
  exits.
- **Timeouts:** a file still running after `PANDASTACK_TEST_FILE_TIMEOUT_MS`
  (default 10 minutes) is killed and fails.
- **Timing-sensitive files:** a few files with sub-second wall-clock budgets run
  first, alone.
- **One file at a time:** `PANDASTACK_TEST_JOBS=1` runs the files one after another,
  each still in its own process and judged by the same rule as a parallel run.

### Standalone

PandaStack needs no other toolkit. `install.sh` needs Node to merge into your
`settings.json` and for `--codex`.
- **Other tools' entries:** when one sits where PandaStack links, it is backed up,
  never deleted.
- **Your `settings.json`:** merged into, not replaced.
- **Reference check:** `scripts/check-refs.mjs` (run by `validate.sh`) fails when
  a file names a skill, agent, workflow or command that this repo does not ship and
  Claude Code does not build in. So a tool that works only next to another toolkit
  cannot slip in.
- **CI:** runs every check on a fresh machine with nothing else installed.

### Skill lint

`scripts/lint-skills.mjs` checks every `SKILL.md` that the catalog
(`spec/offering-capabilities.json`) ships; vendored trees are not linted. Each rule
is pass or fail:

| Rule | Passes when |
|---|---|
| `FRONTMATTER` | `---` frontmatter has `name` and `description`, every line is `key: value`, and `name` is the directory name |
| `DESCRIPTION` | the description is at most 1024 characters and says when to use the skill ("Use when ...", "when the user says ...") |
| `BODY_LENGTH` | the body is at most 500 lines |
| `NUMBERED_STEPS` | the procedure has steps numbered 1 and 2 (list items or headings) |
| `STEP_COMMAND` | there is a concrete command: a shell code block or an inline `command` |
| `ERROR_RECOVERY` | a heading such as "Error recovery" or "Troubleshooting" opens a table or `failure -> fix` list, and no fix is only "try again", "retry" or "rerun" |

The last three are procedure rules, and reference contracts (catalog kind
`shared-reference-contract`) are exempt.

**The baseline is a ratchet.** `scripts/skill-lint-baseline.json` lists the
violations accepted when the linter arrived.
- **Fails as `NEW`:** a violation it does not list.
- **Fails as `STALE`:** a listed violation that was fixed, until
  `node scripts/lint-skills.mjs --update-baseline` removes it.
- **Accepting a new violation:** that flag only removes entries, so accepting one
  is a hand edit to the file, made in review.

`tests/lint-skills.test.mjs` runs it in CI.
