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
- `WOULD_REMOVE` is a preview for a measured Linux hunt copy only. Its published ledger, registered detached checkout, local default branch ancestry and clean contents must agree. After activity checks report idle, the command checks that the same hunt still qualifies. Selecting a sibling checkout still checks the hunt against the registered checkout recorded in its intake. No files are removed.
- `bytes=unknown` means no reliable total was available. A `display-only` label can represent a partial source, admin directory, hunt state or undecodable filename. Never pass it to a command. Byte suffixes distinguish undecodable names.
- Exit 0 means the report completed, including any retained uncertain items. Exit 1 means invalid arguments. Exit 2 means incomplete inventory or an output failure. Check the exit code even if the output looks complete. Review every `GC_INCOMPLETE` diagnostic on stderr. Incomplete inventory suppresses all previews.

Discovery uses Python 3 to read a bounded number of names from ordinary directories without following symlinks. If a read is incomplete, the report shows a diagnostic. An observed worktree registration change invalidates the listed sizes and flags for worktrees and hunts. Stale checkout pointers, symbolic heads outside local branches, and unrecognized bare layouts such as reftable placeholders produce uncertain rows without a size or cleanup preview.

Allocated bytes count each inode once within an item, including the link itself for symlinks. Shared files, overlapping roots and copy-on-write storage make the sum unreliable as a reclaimable-space estimate. Directory metadata is rechecked after each walk. Changes can still escape detection during concurrent writes. Discovery processes up to 8,192 entries per directory and 65,536 per source. Size walks stop above one million entries or depth 128.

### Known conservative results

- Selecting a primary checkout created with `git init --separate-git-dir` can report `checkout-mismatch` and omit repository inventory. The default clone path can report `root-unavailable` when the home directory permits traversal but denies listing, even if the path is supplied explicitly.
- A hunt stays at `KEEP` when its intake owner is itself a hunt tree or when the selected linked checkout is backed by a bare repository.
- A waiting process wrapper can still trigger `process-active` if its arguments contain the explicit default clone path.

## Check before acting

Decode the JSON path without shell evaluation. Check `git -C "$repo" worktree list --porcelain` and `GIT_OPTIONAL_LOCKS=0 git -C "$path" -c core.fsmonitor=false status --ignored` for a trusted checkout. Look for open work, untracked files, locks and [managed runs](managed-runs.md). Review the hunt ledger, report and evidence and preserve them for the review gate. Check clone alternates, shared dependencies and other projects using the directory. A branch name alone cannot tell you whether work is disposable.

Tree proof requires Git 2.43+ for `git show-ref --exists`. Older versions yield `KEEP` with `git-proof-show-ref` at that probe. The report uses local history and never fetches.

On macOS, eligible hunts stay at `KEEP process-visibility` after earlier checks pass. On the observed Mac, three long-lived processes with mixed user credentials hid their working directories and arguments. Flattened `ps` output cannot rule out references to the tree. Other unsupported platforms also remain report-only.
