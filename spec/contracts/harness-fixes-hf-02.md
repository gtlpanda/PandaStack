# HF-02: intake detects an autobuild "passes" flip

The first of three features (HF-02, HF-03, HF-04) that let /bughunt settle the
features file of an autobuild PR by running its acceptance tests, instead of every
such PR ending `manual_review` ("regression partly covered, contract partly
covered"). HF-01 (bughunt-flow escalates when every hunter fails) is separate and
is not part of this work.

Why: autobuild flips `"passes": false -> true` in its features file. Hunters are
read-only and told not to run tests, so the regression and contract hunters list
that file as a `not_covered` area, which makes their lens `partial`, which makes
the disposition `manual_review`. Trusting the flip is rejected (any commit can flip
a flag without a passing test). Design B: intake recognises a flip that is nothing
but a flip (HF-02), the graph and the disposition treat it as settled by acceptance
runs (HF-03), and evidence.mjs runs those tests at the head (HF-04).

HF-02 only detects and records. Nothing reads the new field until HF-03.

## Files a builder may edit

- graphs/hunt/skills/bughunt/intake.mjs
- New implementation tests under graphs/hunt/tests/ or tests/ (new files only), and
  the progress entry.

Nothing else changes. No SKILL.md, agent file, workflow, catalog or frozen test.

## The intake.json field

intake.json always has a top-level `acceptance` field: `null`, or

```
{ "file": "<featuresFile>", "flips": [ { "id": "<feature id>", "test": "<feature test path>" }, ... ] }
```

- `file` is the `featuresFile` string exactly as autobuild.json gives it at the
  merge-base.
- Each flip has exactly the keys `id` and `test`, copied from the head's feature.
- Flips are in the features file's order.
- `flips` is never empty: zero flips is `null`.

## When it is set

`acceptance` is set only when every one of these holds; otherwise it is `null`:

1. `autobuild.json` exists at the merge-base and parses as JSON.
2. `autobuild.json` is unchanged between the merge-base and the head (same blob;
   absent at the head counts as changed).
3. Its `featuresFile` is a plain repo-relative path: a non-empty string with no
   leading `/`, no `\`, no NUL, no `..` segment, no segment starting with `-`, and
   equal to its own `path.posix.normalize`.
4. The features file exists at both the merge-base and the head.
5. The file is equal at both commits except for `passes` values. Compare with
   `featuresWithoutPasses` from graphs/autobuild/tool/lib/features.mjs (import it;
   do not copy it). Both results must be non-null and equal. A file that does not
   parse at either commit is never equal: `null === null` is not a match.
6. Both commits have a `features` array of the same length. A feature's `passes` is
   "changed" when the values at the two commits differ (`!==`). Every changed
   feature goes from exactly `false` to exactly `true`. A missing `passes`, a
   string `"true"`, or any `true -> false` change makes the whole field `null`.
7. Every flipped feature has a non-empty string `id` and a `test` that is a plain
   repo-relative path (rule 3), and no two flipped features share an `id`. The
   ledger rejects duplicate ids (HF-03), so a duplicate would otherwise make
   `findings.mjs save` fail.
8. Every flipped feature's `test` exists at the head and has the same blob at the
   merge-base. A test that is added, edited or deleted in the diff makes the field
   `null`. A changed test of a feature that is NOT flipped does not matter.
9. At least one flip.

Every git read uses intake's own hook-free `git` wrapper (no hooks, no fsmonitor)
and reads committed content only (`<rev>:<path>`), never the working tree, as
`declaredAtBase` already does for .gitattributes.

## Constraints

- Detection never fails the intake. A read or parse error means `null`; intake
  still prints `INTAKE: OK`.
- The merge-base decides the configuration. A PR cannot point `featuresFile` at a
  file it flips, because rule 2 forbids changing autobuild.json at all.
- graphs/autobuild/tool/lib is frozen for the builder. Import from it; never edit it.
  features.mjs imports only node builtins. intake.mjs already imports a sibling
  graph (graphs/build) by relative path the same way. The catalog drift guard
  derives import edges only into core/skills/<name>, so this adds none: verified,
  the codex-parity and native-runtime suites fail the same set of tests with the
  prototype as on HEAD.
- No new dependency, flag, CLI output line or exit code.

## Non-goals

- Running anything (HF-04), and changing the graph or the disposition (HF-03).
- Recording `testKind` or the runner command. HF-04 reads them from git at the
  merge-base.
- Detecting flips in any file other than the configured `featuresFile`.

## Frozen acceptance

acceptance/harness-fixes/hf-02-intake-acceptance.test.mjs (node:test, 24 cases,
none skipped on any platform). Each case builds a throwaway repo (main = merge-base,
feature = head) and runs the real intake CLI with `--branch feature --base main`.
Detected: a single flip; several flips in file order; a flip plus a whitespace-only
reformat; a flip with no other change; a flip next to a changed test of a feature
that is not flipped. `null`, asserted with `Object.hasOwn(intake, 'acceptance')` and
`strictEqual(null)`: a flip plus a description edit; a flip plus an added feature; a
flip in a non-configured file; the PR repoints `featuresFile`; any other
autobuild.json edit; the flipped test edited; the flipped test deleted;
`true -> false` (alone and mixed); `passes` missing -> true; `"true"`; no
autobuild.json; autobuild.json added by the PR; unparseable autobuild.json; zero
flips; a features file unparseable at both commits; the features file deleted, or
missing at the merge-base; an unsafe `featuresFile`; two flipped features sharing
one id; a flipped test that is
missing, unsafe or not a string. Every case also asserts the intake still exits 0
with `INTAKE: OK`.
