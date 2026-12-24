# Inspect PandaStack disk usage

Run the report from your PandaStack checkout. Give it the absolute root of the project you want to inspect.

```sh
node scripts/pandastack.mjs gc --repo /absolute/project
node scripts/pandastack.mjs gc --repo /absolute/project --clones-root /absolute/clones
```

Use physical paths without symlinks, trailing slashes or dot segments. The default clone root is `~/autobuild`. Only its direct children are considered. The command is read-only. It rejects `--apply`.

## Read the report

Each line shows the decision, item kind, allocated bytes, JSON-quoted path and reason. For example,

```text
KEEP installation bytes=8388608 "/project/.git/harness-dev/kit-example" report-only-installation
KEEP hunt bytes=unknown "/project/.git/bughunt/topic/tree" report-only-hunt size-changed
```

- `KEEP` covers active work, unknown state and items outside the preview scope. Kits, native runs, linked worktrees and clones always stay. Flags include locked, prunable and missing registrations.
- `WOULD_REMOVE` is a preview for a measured Linux hunt copy only. Its published ledger, registered detached checkout, local default branch ancestry and clean contents must agree. Activity checks must report idle. No files are removed.
- `bytes=unknown` means no reliable total was available. A `display-only` label can represent a partial source, admin directory, hunt state or undecodable filename. Never pass it to a command. Byte suffixes distinguish undecodable names.
- Exit 0 means discovery completed. Exit 1 means invalid arguments. Exit 2 means incomplete inventory. Review every `GC_INCOMPLETE` diagnostic on stderr. Incomplete inventory suppresses all previews.

Allocated bytes count each inode once within an item, including the link itself for symlinks. Shared files, overlapping roots and copy-on-write storage make the sum unreliable as a reclaimable-space estimate. Directory metadata is rechecked after each walk. Changes can still escape detection during concurrent writes. Discovery processes up to 8,192 entries per directory and 65,536 per source. Size walks stop above one million entries or depth 128.

## Check before acting

Decode the JSON path without shell evaluation. Check `git -C "$repo" worktree list --porcelain` and `GIT_OPTIONAL_LOCKS=0 git -C "$path" -c core.fsmonitor=false status --ignored` for a trusted checkout. Look for open work, untracked files, locks and [managed runs](managed-runs.md). Review the hunt ledger, report and evidence and preserve them for the review gate. Check clone alternates, shared dependencies and other projects using the directory. A branch name alone cannot tell you whether work is disposable.

Tree proof requires Git 2.43+ for `git show-ref --exists`. Older versions yield `KEEP` with `git-proof-show-ref` at that probe. The report uses local history and never fetches.

On macOS, eligible hunts stay at `KEEP process-visibility` after earlier checks pass. On the observed Mac, three long-lived processes with mixed user credentials hid their working directories and arguments. Flattened `ps` output cannot rule out references to the tree. Other unsupported platforms also remain report-only.
