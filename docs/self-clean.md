# Inspect PandaStack disk usage

## What a hunt cleans up itself

Every hunt reads the code in its own checkout, `<git folder>/bughunt/<key>/tree`. When the hunt is over, finished or stopped, it removes that checkout with the same proof and the same plain `git worktree remove` as `gc --apply` below. The ledger, report, evidence, reproductions and fixes stay, and the next hunt makes the checkout again.

- **Kept, with one `note:` line that says why:** anything changed, untracked or ignored in it, a commit that only the hunt's own `bughunt/<key>` branch holds, a process working inside, a hunt lock, a hunt that has not saved its result, another hunt of the same branch that began in the last day and has not ended (one that saved a finished result counts as ended an hour later), and uncommitted work in your own checkout when the hunt began. Steps left to another provider keep it for a day.
- **After a crash:** the next intake looks at the finished hunts of other branches that were unchanged for an hour, for at most about 20 seconds. A hunt that crashed before it saved a result keeps its checkout until the next hunt of that branch is over, and holds that one back for a day at most. While a hunt holds the repository's lock nothing is removed; that hunt does this at its own end.
- **A hunt that starts during a removal** of the same branch's checkout is refused at once and says so; start it again in a moment. Hunts of other branches are not affected. `gc --apply` does the same, and it holds the repository's hunt lock, so Codex and autobuild hunts of every branch are refused until it ends. A removal that is killed stops no later hunt once its `git` has ended. It can leave a part of the checkout: a new hunt of that branch makes it whole again, otherwise it stays and `gc` names it.
- **Two sessions at once:** hunts of different branches can start, end and clean up at the same time, and one checkout has one removal at a time (`being-removed`). Do not run `git worktree prune` yourself while a hunt removes its checkout: it can hand that checkout's registration to a new one, which the removal then breaks.
- **Deleted by hand:** the registration of a hunt's `tree` or `fix` folder that is gone is replaced when a hunt makes that folder again, and dropped by the next intake or cleanup in that repository (not with `PANDASTACK_CLEAN_HUNT_TREE=0`). Git itself drops it only after its own expiry, three months by default. Registrations of your own worktrees are left alone.
- **macOS:** it works the same way, with `lsof` and `mount` in place of `/proc`. Where `lsof` gives no listing that can be trusted, or the path holds a backslash or a character outside plain ASCII, the checkout stays.
- **A hunt you stop** removes nothing; a later one does.
- **Off:** set `PANDASTACK_CLEAN_HUNT_TREE=0`. Then only `gc --apply` removes checkouts.

Fix checkouts (`fix`) and logs are not removed.

## See what is left

Run the report from your PandaStack checkout. Give it the absolute root of the project you want to inspect.

```sh
node scripts/pandastack.mjs gc --repo /absolute/project
node scripts/pandastack.mjs gc --repo /absolute/project --clones-root /absolute/clones
node scripts/pandastack.mjs gc --repo /absolute/project --apply
```

Use physical paths without symlinks or dot segments. Omit the trailing slash on the project root. The default clone root is `~/autobuild`. You can also pass that path explicitly, with or without a trailing slash. Only direct children are considered. Without `--apply` the command is read-only.

## Read the report

Each line shows the decision, item kind, allocated bytes, JSON-quoted path and reason. Control and bidirectional formatting characters are escaped.

```text
KEEP installation bytes=8388608 "/project/.git/harness-dev/kit-example" report-only-installation
KEEP hunt bytes=unknown "/project/.git/bughunt/topic/tree" uncertain registration-missing
```

- `KEEP` covers active work, unknown state and items outside the preview scope. Kits, native runs, linked worktrees and clones always stay. Look for `locked`, `prunable`, `size-missing` or `missing` for a vanished checkout, and `registration-missing` for an unregistered hunt. An incomplete listing can produce `registration-unknown`, `lock-unknown` and `prune-unknown`.
- `WOULD_REMOVE` is a preview for a finished hunt's checkout on Linux or macOS. No files are removed. All of these must hold, and the checkout is proven twice:
  - The saved hunt finished or stopped at this commit. A hunt run from Claude Code may have no `report.md`.
  - The checkout is registered, detached and unlocked, and its contents equal the commit exactly, with no ignored or untracked files.
  - A local branch, a tag or a remote-tracking ref still holds the commit, not counting the hunt's own `bughunt/<key>` branch, so the checkout can be made again. The commit need not be merged.
  - The repository has no hunt lock.
  - No commit was made inside the checkout.
  - The hunt's records and the checkout's Git metadata have not changed for 24 hours (`recent-hunt`), and no visible process is working inside the checkout (`process-active`).
- `REMOVED` appears only with `--apply` (see below).
- `bytes=unknown` means no reliable total was available. A `display-only` label can represent a partial source, admin directory, hunt state or undecodable filename. Never pass it to a command. Byte suffixes distinguish undecodable names.
- Exit 0 means the report completed, including any retained uncertain items. Exit 1 means invalid arguments. Exit 2 means incomplete inventory, a failed removal or an output failure. Check the exit code even if the output looks complete. Review every `GC_INCOMPLETE` diagnostic on stderr. Incomplete inventory suppresses all previews, except that a gap in the clones does not hold back hunts.

Discovery uses Python 3 to read a bounded number of names from ordinary directories without following symlinks. If a read is incomplete, the report shows a diagnostic. An observed worktree registration change invalidates the listed sizes and flags for worktrees and hunts. Stale checkout pointers, symbolic heads outside local branches, and unrecognized bare layouts such as reftable placeholders produce uncertain rows without a size or cleanup preview.

Allocated bytes count each inode once within an item, including the link itself for symlinks. Shared files, overlapping roots and copy-on-write storage make the sum unreliable as a reclaimable-space estimate. Directory metadata is rechecked after each walk. Changes can still escape detection during concurrent writes. Discovery processes up to 8,192 entries per directory and 65,536 per source. Size walks stop above one million entries or depth 128.

### Known conservative results

- Selecting a primary checkout created with `git init --separate-git-dir` can report `checkout-mismatch` and omit repository inventory. The default clone path can report `root-unavailable` when the home directory permits traversal but denies listing, even if the path is supplied explicitly.
- A hunt stays at `KEEP` when its intake owner is itself a hunt tree or when the selected linked checkout is backed by a bare repository.

## Remove finished checkouts

`--apply` removes the hunt checkouts a preview would offer, and nothing else. For each one it takes the repository's hunt lock. While holding it, it repeats the checkout, 24-hour and working-process checks and lists the checkout once more. Then it runs plain `git worktree remove`, never `--force`. It prints `REMOVED` only after the folder and its registration are gone.

The ledger, report, evidence, reproductions, fixes and the hunted commit stay. A later hunt makes the checkout again. Run it for the checkouts that hunts kept or left before they cleaned up themselves.

It stops at the first failure: that hunt shows `removal-failed`, later ones `stopped-after-failure`, and the exit code is 2. Look at the named checkout before running it again, because it can be partly removed. If the command is killed, `native-hunt.lock` can stay in the Git folder and block hunts. Check that no hunt is running before you remove it.

If the output is closed early, for example by `| head`, it stops, and stderr names a checkout that was removed but not reported.

Do not write into a hunt checkout while `--apply` runs. A hunt that starts meanwhile is refused, because its checkout is being removed or for the lock. An ignored file written in the last moment before a removal is deleted with the checkout.

## Check before acting

Decode the JSON path without shell evaluation. Check `git -C "$repo" worktree list --porcelain` and `GIT_OPTIONAL_LOCKS=0 git -C "$path" -c core.fsmonitor=false status --ignored` for a trusted checkout. Look for open work, untracked files, locks and [managed runs](managed-runs.md). Review the hunt ledger, report and evidence and preserve them for the review gate. Check clone alternates, shared dependencies and other projects using the directory. A branch name alone cannot tell you whether work is disposable.

The report uses local history and never fetches. It cannot see a hunt that has been idle for 24 hours and only reads the checkout by absolute path. Such a hunt would fail and need another run. Its saved records are outside the checkout.

The working-process check reads `/proc` on Linux and `lsof` on macOS. If it cannot get a listing it trusts, the hunt stays at `KEEP process-visibility`. That includes other platforms, a missing, failing or slow `lsof`, and on macOS a checkout path with a backslash or a character outside plain ASCII.
