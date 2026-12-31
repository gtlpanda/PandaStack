# Replay past hunt steps with two versions

`scripts/evals/hunt-replay.mjs` repeats the reproducer step of finished hunts with an old and a new PandaStack
checkout, using the same model and inputs, and reports the difference. Every other step is answered from the saved hunt,
so only the reproducer reaches a model. `--help` lists every option.

```sh
node scripts/evals/hunt-replay.mjs --old ../pandastack-old --new . --items items.json --out ../replay-1 \
  --provider codex --model <id> --effort high --target tokens
```

This prints the plan and sends nothing. **`--run` starts real, paid model steps.**

```json
[{ "repo": "../my-project", "hunt": "my-branch-1a2b3c/ledger.json", "finding": "F1" },
 { "repo": "../my-project", "hunt": "my-branch-1a2b3c/native/hunt-1/result.json", "finding": "F2" }]
```

## What it keeps

- **Declined work is never sent again.** A hunt with a decline in its records is skipped, whichever provider
  declined, at any commit of the change or any commit hunted under the same name. This is stricter than a hunt, which
  asks only about its own commit and provider. In a shallow or grafted repository every item is skipped, because
  commits may be missing. **Not found:** a decline on a branch that was then rebased and hunted under another name, for
  example as a pull request. The two versions of an item run one after the other. A decline is
  saved the moment it is read, and ends that item for both versions and that hunt for every later replay, along with
  hunts of branches that build on it. The hunt's own records are read again before each step. An answer that cannot be
  explained, or that is not in the asked form, is held the same way. So is every answer that
  wrote no test, whatever its reason, because some reasons are refusals and no rule about wording finds them all. The
  other items go on, except those of the same hunt or of a branch that builds on it.
- **Limit:** `--max-steps` (default 40) counts both versions together and is checked before anything starts.
- **Same settings:** each version has its own provider, model and effort. If they differ, or a version would send
  something else, nothing is sent.
- **Same inputs:** the step gets the saved finding and the skeptic's or referee's saved reason. A finding on a change to
  documents only is replayed as if the impact map had asked for its hunter, as it did then.
- **Sources are only read.** Work happens in private copies, removed at the end and on a stop signal. A stop before
  the first step leaves no `--out`, so the same command can run again. The exception is installed `node_modules`: they are
  shared with the source, as in a normal hunt. With a version that does not limit what a test writes, a tool that writes a
  cache there writes in the source's folder.
- **Keep the source out of temporary folders.** A version that limits what a test writes gives it an empty `/tmp`, so the
  shared packages of a source in there are missing, and every test that needs one ends as `ERROR`.

- **The host runs nothing a model step can write to.** The copies and logs are in a private folder beside the holds, wherever
  `--out` is, and are put in `--out` only after the last step. Codex steps get no extra writable folders from your Codex
  settings. They lose the temporary folders too if the holds, a version or any hunted repository of the replay is in one.
  **Not covered:** the test a model wrote, when `evidence.mjs` runs it. It has no network. If its version limits files and
  this host can do that, it writes only in its own folders; else it can write wherever you can, also in the copies.

A hold is one file in `~/.local/state/pandastack/hunt-replay/holds`, named after its branch and commit. One marked
`pending` means the answer was lost, for example because the replay was killed. One marked
`unwritten` means the step answered without a test. A person decides whether to remove either. A hold that cannot be read still holds what its name says, and the plan names the file.

## The answer

`scripts/evals/hunt-replay-decision.mjs` holds the whole rule. A pair counts when both versions wrote a test,
neither was declined and this host could run both tests. When it could not, for example because pytest is not installed,
the result is unknown and the pair is left out. Anything the test itself can cause counts
as not settled: it failed for another reason, ran out of time, left a process behind, or has a file type without a runner.

| Answer | When |
|---|---|
| `inconclusive` | fewer than 15 pairs, or no target met |
| `reject` | the new version settles fewer findings (`REPRODUCED` or `PREEXISTING`) than the old one |
| `eligibleForReview` | not worse on settled, and the pairs that differ favour the new version on the one target named up front (exact two-sided sign test, p < 0.05) |

For `tokens`, only pairs in which both versions settled the finding are compared, and there must be at least 15 of them.
A version that settles nothing cannot win by being cheap.

Declines are printed for both versions beside the answer and never change it. There is no declines target.

Answers without a test are left out too, whichever version gave them and whichever went first. The report counts them per
version and gives each reason, shortened. **Read a clear difference between the two counts yourself:** a new version that
gives up more often does not lose for it here.

## Providers and hosts

- **Codex, and endpoints named in `agent-config.json`:** the step runs as in a native hunt.
- **Claude:** the same prompt and answer schema through `claude -p`, with tools to read, and to write only in a folder
  of its own. It has no shell, so it cannot run the check command the instructions offer: its test is run once, after
  the step. A Claude Code hunt itself runs in the Workflow tool, so this compares the instructions, not that host.
  Tested with a scripted CLI only: start with one item, and check that its test was written.
- **macOS, and Linux without namespaces:** the step runs, and tokens and opened files are measured. The reproduction
  itself is not run, because `evidence.mjs` has no isolation there, so the result is unknown and the answer inconclusive.
