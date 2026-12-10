# Installing PandaStack

PandaStack installs as links from one checkout into the directories Claude Code
and Codex read. It copies none of its files: the one file it writes into is a
`settings.json` of your own, which it merges into. So `git pull` updates most of
it in place.

```bash
git clone https://github.com/gtlpanda/PandaStack.git
cd PandaStack
./install.sh --dry-run   # see what would change
./install.sh             # link it
```

## Claude Code, Codex, or both

A plain `./install.sh` serves both apps:
- **Claude Code:** it links the Claude targets (table below).
- **Codex:** when `codex` is on PATH or `~/.agents` exists, it also links the
  Codex entry skills, the same as `--codex` below. If that Codex step fails, it
  only warns and the Claude install stands.

To install for one app only:
- `./install.sh --claude` never touches `~/.agents`.
- `./install.sh --codex` never touches `~/.claude`.

The two flags are alternatives.

**Which provider runs.** Without a flag, PandaStack follows the app you are in,
which is Claude when it detects neither. Each command decides in its own order:

| Command | Order |
|---|---|
| `autobuild run` | `--backend`, then `AUTOBUILD_BACKEND`, then a `"backend"` pin in `autobuild.json`, then the app you are in, then Claude |
| `autobuild init` | `--backend`, then `AUTOBUILD_BACKEND`, then the app you are in |
| `/build-app`'s driver and `pandastack doctor` | `--backend`, then the app you are in |

`PANDASTACK_PROVIDER=claude|codex` overrides the detection
(`core/skills/native-runtime/host-provider.mjs`).

**Codex-only runners.** These are not host-wired:
- `bughunt`'s `native-cli.mjs`, and the blueprint, dev and release CLIs. The
  skills' `## Codex runner` sections point a Codex session to them.
- the QA loop's `qa-loop.mjs`, which `/build-app`'s driver runs for its final QA.

**USD budgets.** From inside Codex, a project that sets a USD budget
(`limits.totalBudgetUsd`) fails to load for a bare `autobuild run`, because Codex
reports no dollar cost. Pass `--backend claude` or pin the backend.

## Codex entry skills

```bash
./install.sh --codex --dry-run
./install.sh --codex
./install.sh --codex --uninstall  # remove these links and restore conflicts
```

**What it links.** Into `~/.agents/skills`, every offering the offering catalog
(`spec/offering-capabilities.json`) marks Codex install-eligible, meaning every
offering whose codex row is not `unavailable`. Today that is all 47 catalog
offerings: 45 entry skills and 2 libraries (`decisions`, `native-runtime`).
- **How it reads the catalog:** through `core/skills/native-runtime/install-plan.mjs`,
  so `--codex` needs `node` on PATH.
- **Missing dependency:** if a planned skill's declared dependency is missing
  from the checkout, it exits 2 and changes nothing.
- **What it never touches:** Claude's settings, hooks and credentials, agent
  definitions or workflows, git hooks, and PATH commands.
- **The one thing it adds besides links:** it registers and trusts the review-gate
  hook in Codex's `hooks.json`.
- **Runners:** the linked skills use this checkout's native runners.

**Another location.** Set `PANDASTACK_CODEX_SKILLS_DIR` to an absolute directory,
for example `$HOME/.codex/skills`.

**Conflicts.**
- Conflicting entries are backed up beside that directory, under
  `.pandastack-codex-backups-<directory-name>/`.
- Foreign skills, and replacements made after installation, are kept.
- `--uninstall` restores the backed-up skills. It stops with an error if the
  backup holds a skill that is no longer in the plan.

**Skipping.** In this mode, `--skip` takes `skills` or any planned skill. Skipping
`skills/bughunt` also leaves the Codex review gate unregistered.

**Symlinked directories.** `--codex` never links, backs up or unlinks anything
through a symlinked destination or ancestor. It accepts one symlinked layout: the
common shared skills directory, `~/.agents/skills -> ~/.claude/skills`.
- **It counts as shared when** the Codex skills directory resolves to the real
  Claude skills directory, plus a second test:
  - **for install:** that directory's `bughunt` links to this checkout;
  - **for uninstall:** the review gate is registered.
- **What `--codex` does there:** the Claude install's links already are the Codex
  entries. So `--codex` only registers and trusts the review gate, and
  `--uninstall --codex` only removes it.
- **Any other symlinked layout** is refused; choose a real, dedicated skills
  directory.

No account installation is needed to run the repository's CLIs directly.

## Your existing `~/.claude/settings.json`

If it is already a file of your own, it is **merged, not replaced**. The one
exception: a file that is valid JSON but not an object is backed up and replaced
by a link. When it is merged:
- **Hooks:** ours (the review gate) are added after yours.
- **Other keys:** keys you lack are filled in, and every key you have keeps your
  value.
- **`permissions`:** never touched.
- **Status line:** `core/bin/statusline.sh` (needs `jq` and `git`) is filled in
  only if you have no `statusLine` of your own.
- **The dry run** lists each addition.
- **Backup:** the file from before the merge is kept in the backup dir.
  `--uninstall` puts it back byte for byte while the file is still what the merge
  wrote. If you edited it since, uninstall removes only our hooks.

To keep a file out entirely:

```bash
./install.sh --skip=settings.json,CLAUDE.md
```

`--skip` takes any target from the table below, or a whole directory
(`--skip=agents`). An unknown name is an error, not a silent install. It uses the
target name (`--skip=agents/fixer.md`), not the repo path.

## What gets linked for Claude Code

`install.sh` never links the whole `~/.claude/`, which holds credentials,
sessions, history and project state.
- **Backups:** it backs up anything already in the way to
  `~/.claude/backups/<timestamp>/`, with a manifest, then links.
- **Re-running:** it is safe to re-run. Links that are already correct are
  skipped, and no new backup is made.

| Repo path | Target | How |
|---|---|---|
| `settings.json` | `~/.claude/settings.json` | one symlink, or merged into your own file |
| `CLAUDE.md` | `~/.claude/CLAUDE.md` | one symlink |
| `loop.md` | `~/.claude/loop.md` | one symlink |
| `{core,kit,graphs/*}/skills/<name>/` | `~/.claude/skills/<name>` | one symlink **per skill** |
| `{core,kit,graphs/*}/agents/<name>.md` | `~/.claude/agents/<name>.md` | one symlink **per agent** |
| `{core,kit,graphs/*}/workflows/<name>.js` | `~/.claude/workflows/<name>.js` | one symlink **per workflow** |
| `{core,kit,graphs/*}/commands/<name>.md` | `~/.claude/commands/<name>.md` | one symlink **per command** |
| `{core,kit,graphs/*}/bin/<name>` | `~/.claude/bin/<name>` | one symlink **per script** |
| `graphs/autobuild/tool/bin/autobuild` | `~/.local/bin/autobuild` (`PANDASTACK_BIN_DIR`) | one symlink; `--skip=local-bin/autobuild` |

Every entry is linked on its own, not as a whole directory, so entries other tools
installed (plugins, gstack, your own one-offs) keep working alongside these.
- **The review skill:** it is named `harness-review` so it does not collide with
  gstack's `review`.
- **Unique names:** every agent, skill, workflow, command and bin script lands
  in one flat `~/.claude/<dir>/`, so each name must be unique across `core/`,
  `kit/` and all graphs. `validate.sh` and `install.sh` both refuse duplicates.

## Update

```bash
cd PandaStack && git pull && ./install.sh
```

Links point at the checkout, so most edits take effect on the next session
without re-running install. Re-run it after a skill or agent is added or removed:
it links new entries and prunes dangling links to removed ones.

## Uninstall

```bash
./install.sh --uninstall
```

This removes only symlinks that point into this repo. It then restores the most
recent backup (the files that were in the way at install time) and deletes the
emptied backup dir.

## Machine-specific settings

Claude Code reads these settings files from disk, in increasing precedence. A
launcher can add more with `--settings`, as `configure-agents.mjs claude` does.
1. `~/.claude/settings.json` (user);
2. `.claude/settings.json` (project);
3. `.claude/settings.local.json` (project, gitignored).

**There is no user-level `settings.local.json`.** So:
- **Portable settings** go in this repo's `settings.json`.
- **Machine-specific settings** (hook commands with absolute paths, local plugins)
  go in the project's `.claude/settings.local.json`, or in your shell environment.
  `settings.local.json` is gitignored here, and the pre-commit hook refuses to
  commit it.
- **Claude Code's own writes:** Claude Code writes to `~/.claude/settings.json`,
  for example on `/config` changes and plugin toggles.
  - **Untested on this setup:** whether those writes go through the symlink (the
    repo file changes and the link survives) or replace the link with a regular
    file.
  - **How to check:** after your first `/config` change, run
    `[ -L ~/.claude/settings.json ] && echo link || echo file`. If it is a file,
    diff it against the repo.
  - **Re-running `install.sh`** merges into a regular file. It replaces one only
    when the file is valid JSON but not an object.
