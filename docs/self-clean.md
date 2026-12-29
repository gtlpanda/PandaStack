# Inspect PandaStack disk usage

Run the report from your PandaStack checkout. Give it the absolute root of the project you want to inspect.

```sh
node scripts/pandastack.mjs gc --repo /absolute/project
node scripts/pandastack.mjs gc --repo /absolute/project --clones-root /absolute/clones
```

Use physical paths without symlinks or dot segments. Omit the trailing slash on the project root. The default clone root is `~/autobuild`. You can also pass that path explicitly, with or without a trailing slash. Only direct children are considered. The command is read-only and rejects `--apply`.

## Read the report

Each line shows the decision, item kind, allocated bytes, JSON-quoted path and reason. Control and bidirectional formatting characters are escaped.

```text
KEEP installation bytes=8388608 "/project/.git/harness-dev/kit-example" report-only-installation
KEEP hunt bytes=unknown "/project/.git/bughunt/topic/tree" uncertain registration-missing
```

- `KEEP` covers active work, unknown state and items outside the preview scope. Kits, native runs, linked worktrees and clones always stay. Look for `locked`, `prunable`, `size-missing` or `missing` for a vanished checkout, and `registration-missing` for an unregistered hunt. An incomplete listing can produce `registration-unknown`, `lock-unknown` and `prune-unknown`.
- `WOULD_REMOVE` is a preview for a finished hunt's checkout on Linux or macOS. No files are removed. All of these must hold, and the checkout is proven twice:
  - The saved hunt is done at this commit with no declined step. A hunt run from Claude Code may have no `report.md`.
  - The checkout is registered, detached and unlocked, and its contents equal the commit exactly, with no ignored or untracked files.
  - A local branch or remote-tracking ref still holds the commit, so the checkout can be made again. The commit need not be merged.
  - The repository has no hunt lock, refusal receipt or recorded decline.
  - No commit was made inside the checkout.
  - The hunt's records and the checkout's Git metadata have not changed for 24 hours (`recent-hunt`), and no visible process is working inside the checkout (`process-active`).
- `bytes=unknown` means no reliable total was available. A `display-only` label can represent a partial source, admin directory, hunt state or undecodable filename. Never pass it to a command. Byte suffixes distinguish undecodable names.
- Exit 0 means the report completed, including any retained uncertain items. Exit 1 means invalid arguments. Exit 2 means incomplete inventory or an output failure. Check the exit code even if the output looks complete. Review every `GC_INCOMPLETE` diagnostic on stderr. Incomplete inventory suppresses all previews, except that a gap in the clones does not hold back hunts.

Discovery uses Python 3 to read a bounded number of names from ordinary directories without following symlinks. If a read is incomplete, the report shows a diagnostic. An observed worktree registration change invalidates the listed sizes and flags for worktrees and hunts. Stale checkout pointers, symbolic heads outside local branches, and unrecognized bare layouts such as reftable placeholders produce uncertain rows without a size or cleanup preview.

Allocated bytes count each inode once within an item, including the link itself for symlinks. Shared files, overlapping roots and copy-on-write storage make the sum unreliable as a reclaimable-space estimate. Directory metadata is rechecked after each walk. Changes can still escape detection during concurrent writes. Discovery processes up to 8,192 entries per directory and 65,536 per source. Size walks stop above one million entries or depth 128.

### Known conservative results

- Selecting a primary checkout created with `git init --separate-git-dir` can report `checkout-mismatch` and omit repository inventory. The default clone path can report `root-unavailable` when the home directory permits traversal but denies listing, even if the path is supplied explicitly.
- A hunt stays at `KEEP` when its intake owner is itself a hunt tree or when the selected linked checkout is backed by a bare repository.
- One refusal or decline keeps every hunt in that repository.

## Check before acting

Decode the JSON path without shell evaluation. Check `git -C "$repo" worktree list --porcelain` and `GIT_OPTIONAL_LOCKS=0 git -C "$path" -c core.fsmonitor=false status --ignored` for a trusted checkout. Look for open work, untracked files, locks and [managed runs](managed-runs.md). Review the hunt ledger, report and evidence and preserve them for the review gate. Check clone alternates, shared dependencies and other projects using the directory. A branch name alone cannot tell you whether work is disposable.

The report uses local history and never fetches. It cannot see a hunt that has been idle for 24 hours and only reads the checkout by absolute path. Such a hunt would fail and need another run. Its saved records are outside the checkout.

The working-process check reads `/proc` on Linux and `lsof` on macOS. If it cannot get a listing it trusts, the hunt stays at `KEEP process-visibility`. That includes other platforms, a missing, failing or slow `lsof`, and on macOS a checkout path with a backslash or a character outside plain ASCII.
