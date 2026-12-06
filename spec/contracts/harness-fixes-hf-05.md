# HF-05: install.sh warns when the Claude review gate will not be registered

Frozen acceptance: `node --test acceptance/harness-fixes/hf-05-install-gate-warning.test.mjs`.
Change only `install.sh` (plus docs). Do not edit the acceptance file or any `tests/install-*.test.mjs`.

## Defect

`./install.sh --claude --skip=settings.json,CLAUDE.md` exits 0 with no word about the review gate.
The gate is a `PreToolUse` hook that only the repo's `settings.json` registers. With `settings.json`
skipped, the hook is never registered in Claude Code, so the gate is silently off. Today the only
related message is the stdout `log` in `merge_settings`. It runs only when settings.json is a regular
file of the person's own and is *not* skipped:
`settings.json: skills/bughunt is skipped, so the review gate hook is not merged`.

How install.sh treats an existing `$CLAUDE_DIR/settings.json` when it is not skipped (unchanged):
- a link to ours is kept;
- a regular file is merged by `scripts/merge-settings.mjs`, which adds the hook;
- valid JSON that is not an object, or any other symlink (including one into a person's own config
  repo), is backed up and replaced by a link to ours.

So a Claude install that completes without skipping settings.json always leaves the hook in place.

## Rule

Add one check to `do_install`, after the link loop. It warns when **all** of these hold:

1. It is a Claude install: `CODEX_MODE` is 0. Neither a `--codex` run nor the `--codex` child that
   plain `./install.sh` starts may print it, so a plain install prints it at most once.
2. `skills/bughunt` is not skipped. `is_skipped skills/bughunt` must be false, which also covers
   `--skip=skills`. The skipped-bughunt case keeps its existing behavior.
3. The settings file in effect does not contain the substring `bughunt/gate.mjs`. A missing,
   dangling or unreadable file counts as not containing it. The file in effect is
   `$CLAUDE_DIR/settings.json`, or, when that is a symlink, its resolved final target.
4. One of these:
   - `settings.json` is skipped (`is_skipped settings.json`). Evaluate this in a real run and in
     `--dry-run` alike, because a skipped file is never changed.
   - Or it is a real run (not `--dry-run`) and the file still lacks the gate after linking and
     merging. This is a backstop: by the table above, no current path reaches it, so no acceptance
case exercises it. In `--dry-run`
     with settings.json not skipped, never warn. The install would link or merge it, and the
     on-disk file has not changed yet.

The check never runs for `--uninstall`. The check and its message must not use node: the skip path
is the one install.sh's own error text gives people without node (`pass --skip=settings.json`).
Re-running an install must not warn either (decide from the file, not from what this run linked).

## Pinned warning

Everything goes to **stderr**. Print the first line with the existing `warn` helper
(`printf 'warn: %s\n'`), exactly once:

```
warn: settings.json does not register the PandaStack review gate hook, so the review gate is off in Claude Code
```

The text after it on stderr must contain:
- the words `hooks.PreToolUse`, saying the entry goes there;
- the absolute path of the settings file in effect (as in rule 3);
- this exact compact JSON on one line, which is `JSON.stringify` of the repo's
  `settings.json` `hooks.PreToolUse[0]`, with `${CLAUDE_CONFIG_DIR:-$HOME/.claude}` left unexpanded:

```
{"matcher":"Bash","hooks":[{"type":"command","command":"node \"${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/bughunt/gate.mjs\"","timeout":30}]}
```

The exit status is unchanged (0 in every acceptance case). Other output is not pinned.

## Non-goals

- Never modify, merge into, back up or relink the person's file when settings.json is skipped. That
  includes merging into the target of a foreign symlink.
- Do not offer `merge-settings.mjs merge` as the remedy. It prints to stdout, also fills unrelated
  keys (model, env, statusLine), and redirecting it onto the file truncates the file.
- Do not detect `disableAllHooks: true`, a mangled hook entry, or `PANDASTACK_REVIEW_GATE=0`. The
  check is a substring test only.
- Do not change the Codex gate (`codex_review_gate`) or the existing `merge_settings` message.

## Acceptance cases

Each case runs install.sh in a fresh temp `HOME` with `CLAUDE_CONFIG_DIR=$HOME/.claude`, with
inherited `PANDASTACK_*` and `CODEX_HOME` removed. W = warn exactly once, N = no warning; every case
exits 0.

- W1: `--claude --skip=settings.json,CLAUDE.md` with no settings file. The path shown is `$CLAUDE_DIR/settings.json`.
- W2: the same as W1 with `--dry-run`. Nothing is written.
- W3: settings.json is a symlink to a foreign file without the hook, `--skip=settings.json`. The path
  shown is the target. The link and the target bytes are unchanged.
- W4: settings.json is a regular file of the person's own without the hook, skipped. The file is unchanged.
- W5: plain `./install.sh --skip=settings.json` with `~/.agents` present, so the Codex pass runs.
  The warning appears exactly once.
- W6: as W1 with a `node` that exits 1 first on PATH. The full warning still appears.
- N1, N2, N3: a normal `--claude` install with no file, a regular file of the person's own (merged),
  or a foreign link (replaced). N1 and N2 run twice; the second run must not warn.
- N4: `--dry-run` of N1, N2 and N3.
- N5: `--skip=settings.json` where the file in effect (a foreign link target, or a regular file)
  already has the gate group, in a real run and in `--dry-run`.
- N6: `--skip=skills/bughunt,settings.json` and `--skip=settings.json,skills`, in a real run and in `--dry-run`.
- N7: `--skip=skills/bughunt` over a regular file of the person's own. The existing stdout message
  is still logged, and there is no new warning.
- N8: `--codex` only, with an isolated skills dir and Codex home.
- N9: `--claude --uninstall`.
