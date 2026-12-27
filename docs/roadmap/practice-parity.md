# Practice parity roadmap

Status: active from 2026-12-23 (owner approved items 1-5). Statuses are as of `1636789` (the merge of PR #203).
Item 3's tools are merged. Item 1 is in progress. Items 2, 4 and 5 are not built, and their live parts wait on
item 1. Items 6-10 are **proposed** and not yet approved. Every backlog item, target grade and measurement is a
proposal until it lands with its own evidence.

**What this tracks.** How closely PandaStack follows 13 engineering practices (A01-A13) for agent-driven
development. These practices come from two talks by Lauren Tan
([part 1](https://youtu.be/PaPpyQocMww), [part 2](https://youtu.be/wZPBQYuAC_s)). The page records each
practice's grade, the work that would raise it, and how a grade is allowed to move.

**Source.** The PandaStack differential audit of 2026-12-23. It ran against the audit specification
"PandaStack harness differential audit". The audit's baseline revision was
`092e62b2b8b2fc1d87fb842edbec6fff91ef83a3` (`092e62b`, the merge of PR #149). It ran in a detached clean
worktree on Darwin arm64 with Node v25.9.0. Only local Node checks ran, and no model backend did. The report
and spec are not committed, so this page is the durable record of their grades and backlog. It copies
those facts and adds nothing to them. Anything this page adds is marked **proposed** or **unverified**.

**Scope limits that come with the grades.**
- Grades describe the source tree at `092e62b`. They cannot certify an installed copy. The audit found the
  installed Claude and Codex copies differed from the source: no `site-qa` install entry, and `dev` and `site-qa`
  files that do not match the baseline.
- The one browser check the audit tried was blocked. `node --test graphs/site-qa/integration/browser.test.mjs`
  exited 1 with `ERR_MODULE_NOT_FOUND` for `playwright`, so the saved-note persistence outcome is
  **unverified**.
- File:line references below are as of `092e62b`. PR #150 changed `graphs/site-qa/optional/site-qa/plan.mjs`
  and `fixture-browser.mjs` after the audit. `run.mjs`, `browser.mjs`, `integration/browser.test.mjs` and
  `graphs/qa/` are unchanged from `092e62b` to `1636789`.

## The opening finding

The audit started from a synthetic report, "I saved the note. After I refresh, it's gone."

- **Known journey.** If a developer supplies the browser plan, the optional site-qa runner can check
  persistence after reload at two widths. The plan has to give the app, its broken and fixed behaviors, the
  selectors and the expected text.
- **Report alone.** Given only the sentence, the first manual handoff is choosing the note screen and the
  disposable state to use. Neither normal backend selects the example, provisions it and returns its result to
  QA.

The audit's recommendation is to reuse the runner. Connect one journey the target project owns to the final
QA decision, as an optional observation. Keep the independent project checks and the human release decision.

## Grades

Evidence labels, from the audit:
- **O**: observed during the audit run
- **Rcd**: recorded earlier
- **Sx**: source only
- **Doc**: documentation or prompt only
- **U**: unavailable

Confidence is **H** (high) or **M** (moderate) in that limited claim. "Both" means Claude Code and Codex.

Grade scale, from the audit spec:
- **0**: missing
- **1**: documented
- **2**: available
- **3**: integrated
- **4**: demonstrated

The audit gave no grade 4. A row splits when the grade differs by scope. One grade has moved since the audit:
A01 correction time, from U to 2 at `1636789` (item 3).

The **target grade** column is **proposed by this page**, not set by the audit. It follows from the grade scale
and the backlog item linked to that practice. "No target set" marks a gap the audit traced to deliberate policy
or to the target project's own setup.

| ID | Practice | Scope | Current grade | Evidence | Target (proposed) | Owner layer (gap cause) | Backlog |
|---|---|---|---|---|---|---|---|
| A01 | Keep engineering intent with the human; count review and correction time | Both, blueprint and dev | 3 intent / 2 correction time | Doc, Sx; M | 3 correction time | Harness (missing evidence) | 1, 3 |
| A02 | Operate the same interface users encounter | Web, both | 2 | Sx; O blocked (P1); H | 3 | Harness (disconnected implementation); target setup and host provisioning | 1 |
| A02 | | CLI, both | 3 configured / U arbitrary CLI | Sx; H | No target set | Target project (setup) | none |
| A03 | Teach agents where features live and keep that current | Both | 3 owner checks when mapped / 1 manual / 0 automatic | Sx, Doc; M | 3 for targets that annotate tests | Target + harness (missing capability) | 2 |
| A04 | Measure performance directly | Both, web | 1 proposed / 0 measured journey | Doc, Sx; M | 2 | Target + host (missing capability) | 5 |
| A05 | Watch tool use; turn recurring mistakes into skills | Both | 3 change review / 2 recurrence | Sx, Doc; M | 3 recurrence | Harness (missing evidence) | 2; see notes |
| A06 | Evaluate skills with a rubric, isolated runs and different models | Both, offline | 3 offline / 0 live in audited loop | Sx, Doc; H | No target set for live | Host (deliberate policy: no authorized live trial) | 3; see notes |
| A07 | Test the verifier itself | Both | 3 offline / 2 browser | O, Rcd, Sx; H | 3 browser | Harness (disconnected implementation) | 1 |
| A08 | Observe locally, then reuse the same setup in an isolated worker | Both | 3 configured / 2 journey | Sx, Doc; H | 3 journey | Target setup + host (independent reset unproven) | 1, 4 |
| A09 | Take a report and recognize a fix already on main | Both | 3 change hunt / 0 historical report | Sx, Doc; H | 3 historical report | Harness + target (missing capability) | 2, 4 |
| A10 | Keep changes understandable and reversible | Claude Workflow / Codex native | 3 slice checks / U independent revert | Sx, Doc; H | No target set | Human approves (deliberate policy) | 4 |
| A11 | Make the preferred design easy to copy; enforce dependency boundaries | Both | 1 discovery / 3 configured | Doc, Sx; H | No target set | Target project (setup) | 5 |
| A12 | Turn repeated review comments into durable checks | Both, full gate | 3 specific / 2 general | Rcd, Sx; H | 3 general | Harness owner (missing evidence) | 3; see notes |
| A13 | Raise autonomy as reliability and economics justify it | Claude estimates / Codex token and time limits | 3 stops / 2 accounting | Sx, Rcd; H | 3 accounting | Host + reviewer (missing evidence) | 3 |

Key evidence behind the rows, as of `092e62b`:
- **A02 web, A07, A08.** `graphs/site-qa/integration/browser.test.mjs:30-68` uses real Chromium to catch lost
  edits. `graphs/site-qa/optional/site-qa/run.mjs:10-32` runs desktop 1440×900 and narrow 390×844.
  The audit found no direct browser consumer in dev, qa, blueprint, build or knowledge-map.
- **A07.** The audit ran three test files, each exiting 0 with nothing skipped:
  - `node --test tests/eval-runner.test.mjs`: 11 checks
  - `node --test tests/eval-compare.test.mjs`: 11 checks
  - `node --test graphs/site-qa/tests/fixture-*.test.mjs`: 14/14
- **A01, A13.** `docs/dogfood/phase-02.md:93-102` records the only cost and work figures. Active review time
  and correction counts are unknown for that work. At `1636789`, `scripts/review-burden.mjs` can record both and
  `scripts/review-burden-report.mjs` can report them. No workflow calls either one, so A01 correction time is 2
  and A13 accounting stays 2.
- **A12.** `docs/dogfood/phase-02.md:64-79` records a false Done. `graphs/autobuild/tool/test/loop.test.mjs:169-188`
  is the regression test that came from it.
- **A09.** `graphs/hunt/skills/bughunt/intake.mjs:318-342` needs a change. No resolver was found that compares
  a reported build with main.

## Work plan

Order and dependencies come from the audit's backlog (section D). Estimates there assume one engineer,
existing approved isolation, and an available target maintainer. Items 6-10 come from a later source study (see
their section). Status comes from merged pull requests at `1636789`.

```
item 1 (P1) ──┬──> item 2 (P1)
              ├──> item 4 (P2)
              └──> item 5 (P2)
item 3 (P1)   independent of item 1

proposed:
item 1 ──> item 8        item 2 ──> item 9        item 3 ──> item 10
items 6 and 7   independent of item 1
```

1. **Publish one independently observed note outcome** (A01, A02, A07, A08). P1.
   - **Status: in progress, folded into site-qa S1b and S2.**
     - Merged, S1b C1 to C4b: the shared loopback origin rule (#150), the disposable fixture loader (#153), the
       seeded fixture repository (#156), isolated sampling and confirmation (#159), and the fixture audit (#161,
       #163).
     - Not merged: C5, the live Chromium controls and their CI job. The merged tests mock the browser and
       isolation boundary, so a real isolated run is **unverified**.
     - Not started: S2, the QA side report. Nothing outside `graphs/site-qa/` calls the merged code.
   - **Owner:** harness + host, one target.
   - **Estimate:** 3-5 days.
   - **What it does:** reuses `browser.test.mjs:10-68`, `site-qa/run.mjs:10-32` and
     `graphs/qa/tool/qa-loop.mjs:671-678`. It adds a side report for a preselected disposable fixture, which
     needs an approved browser image and seed. It is first because even a perfect route match cannot
     establish persistence, or show a result to the caller, without it.
   - **First slice (audit section E, proposed):** observe saved-note persistence at the QA handoff.
     - Start with the standalone Codex QA host, default off.
     - Run only on a configured final done candidate, after the project checks and before the report, never
       on intermediate fixes.
     - The observation may never upgrade QA or authorize delivery.
     - Keep it beside the QA report, not in it. The frozen contract `spec/contracts/codex-parity-cp-05d.md` pins
       the report keys, imports and processes of `qa-loop.mjs`.
     - Leave `graphs/qa/agents/qa-auditor.md` and the release gate unchanged.
     - Roll back by disabling enrollment.
2. **Resolve one report to a reviewed test** (A03, A05, A09). P1.
   - **Status: not built.** Its lookup can be built before item 1. Running the matched test waits on item 1.
   - **Owner:** the target owns a test annotation (aliases, role, state, route, locator, outcome). The harness
     reads it alongside `graphs/blueprint/skills/blueprint/write-docs.mjs:69-89` and `site-qa/plan.mjs:9-37`.
   - **Estimate:** 2-3 days, assuming item 1 and stable test IDs.
   - **Tests:** unique, ambiguous, screenshot-only and deleted IDs. It asks for clarification or abstains when
     unresolved.
3. **Record review burden** (A01, A06, A12, A13). P1.
   - **Status: tools merged, not yet used by a workflow.** #155 records reviewer start, stop, corrections and
     close. #200 reports them. #201 joins run evidence for cost per verified completion. Usage is in
     [managed runs](../managed-runs.md).
   - **Remaining:** a person or workflow has to record real reviews. No such measurement is recorded in this repository.
   - **Known gap (#201):** a `PATH` entry inside the checkout whose `git` links outside it passes the git lookup
     check.
   - **Owner:** harness. A companion journal, local to each worktree, records reviewer start, stop and correction
     reason.
   - **Estimate:** 1-2 days, assuming consent and local storage.
   - **Tests:** interrupted, duplicate and missing-cost attempts, checked against
     `scripts/evals/compare.mjs:86-101`.
   - **Rollback:** disable collection, keeping the existing ledger semantics.
4. **Historical pair** (A08, A09, A10). P2.
   - **Status: not built.** Its truth table can be built before item 1. Running a pair waits on item 1.
   - **Owner:** the host provisions two isolated builds. The harness binds item 1's evidence, using
     `site-qa/fixture-evidence.mjs:82-89` as precedent.
   - **Estimate:** 4-7 days, if old builds are reproducible.
   - **Tests:** the P4 truth table:
     - old fails, main passes: supports "fixed on main"
     - both fail: the bug persists
     - both pass: unreproduced
     - old passes, main fails: a separate regression
     - a missing or invalid run: inconclusive
   - **Keep:** the hunt unchanged.
5. **Slow-save measurement** (A04, A11). P2.
   - **Status: not built.** Its schedule and summary can be built before item 1. Measuring waits on item 1.
   - **Owner:** the target marks save-to-persisted confirmation, and the host pins hardware and reset.
   - **Estimate:** 2-4 days after item 1.
   - **Method:** alternate ten warm pairs. Report the median paired difference and its spread, with a
     meaningful change declared before the run. No global architecture rule.

### Proposed items from the pstack study

These are the top five gaps from a source-only comparison with
[pstack](https://github.com/cursor/plugins/tree/3f7f415a493a0d5d42c8a178469f0146e8e7f6a1/pstack). Nothing was run
on either side. They are not audit findings, and the practice links are proposed. Sizes are the study's: **S** a
narrow slice, **M** several slices, **L** cross-system or host work.

6. **Exclusive PR ownership and fenced recovery** (A10, A13). L. **Proposed.**
   - **Gap:** that a stalled worker loses write authority before its replacement starts is **unverified**.
   - **What it does:** one lease per PR, a durable handoff, a fenced takeover, and a stop that reaches leaf workers.
   - **Reuse:** `loop.mjs`, `registry.mjs` and `overlap.mjs` in `graphs/autobuild/tool/lib/`, and
     `core/skills/native-runtime/graph-reconcile.mjs`.
   - **Tests:** two independent workers, a stalled owner, a stop, and a replacement.
7. **Read-only PR queue view** (A10, A13). M. **Proposed.**
   - **Gap:** the study found no single view that separates a PR waiting on a gate from one that is stalled or merged.
   - **What it does:** shows checks, review threads and conflicts at each PR's current head, with bounded polling.
     It has no release authority.
   - **Reuse:** `graphs/autobuild/tool/lib/ci/status.mjs` and
     `graphs/release/skills/release-pr/merge-facts.mjs`.
8. **One independent proof on a real app at final QA** (A02, A08). M. **Proposed, extends item 1.**
   - **Gap:** item 1 starts on a synthetic fixture. A run against a real app is **unverified**.
   - **What it does:** adds a setup check, a deterministic reset and a separate readback for one app, so the
     verifier inherits no builder state.
9. **Drift check for reviewed journeys** (A03). M. **Proposed, extends item 2.**
   - **What it does:** rechecks reviewed journeys on a schedule. It fails closed when an ID, starting state or
     expected outcome no longer matches.
10. **Morning exception report** (A01, A13). S. **Proposed, uses item 3.**
    - **What it does:** lists exact revisions, pending decisions, failed evidence, and human time and corrections
      after an unattended run.

### Notes outside the numbered items

- **A05 and A12, recurrence loop (proposed in audit P6).** Maintainers review redacted papercut clusters. Each
  needs an independent red case and a valid green counterexample, then exceptions are recorded. Challenged
  alerts are counted before generalizing. The audit found voluntary friction logs (papercut) but no
  false-alarm denominators. For the P6 example, the audit recommends fixing the command in owner-reviewed target
  config rather than banning directory arguments everywhere.
- **A06, live trial.** A live skill comparison is deliberately not run (host policy, no authorized live trial).
  It moves only through a separately authorized, bounded pilot (see the measurement plan). A different model
  needs its own separately approved paired campaign.
- **Split hunts (outside the audit backlog).** A hunt lens can be assigned to another provider before the hunt
  starts (#196). This repository assigns the security lens to Claude (#199). The hunt counts as complete only when
  both parts cover the same head and merge base. This is an assignment, not a fallback.
- **Auto-merge switch (outside the audit backlog).** `autoMerge` in `.pandastack/merge-policy.json` accepts
  `false`, `true` or `"all"` (#202).
  - `true`, the default without a file, is the conditional rule. `/release-pr` can already merge under it (#198).
    It sends a pull request into a production branch to a person. The default branch counts as production unless
    the policy says otherwise.
  - `"all"` has its rule written, but nothing calls it yet.
  - A passing hunt carries over a base update only when the PR's own changes are identical by object ID and the
    base touched none of its files (#203).
  - Under `"all"`, guarded paths merge without a person: the gate and merge code (`graphs/hunt/`,
    `graphs/release/`, `core/skills/findings/`, `install.sh`, `settings.json`), the merge policy itself
    (`.pandastack/`), the hook directories (`.claude/`, `.codex/`, `.githooks/`, `.husky/`) and `CODEOWNERS`.
    So do protected files (`CLAUDE.md`, `AGENTS.md`, `autobuild.json`, frozen and hash-pinned files). Only a change
    under `.github/` goes to a person. The policy is read at the base, so a PR's own policy edit applies only to
    later PRs.
  - `listedFindings: true` (default `false`) lets a hunt that is not a clean pass merge, under `true` or `"all"`,
    when all of these hold. Anything else goes to a person.
    - The hunt is complete: its last run finished, every routed lens was covered, nothing was dropped over the cap,
      every split-hunt part was read, and every reason for the disposition is an open finding (no acceptance test
      failing or not run, no declined step).
    - Every open finding is MEDIUM or LOW, at any verification status.
    - No open finding is in the security lens, was also reported by it, or says it fails open. That last test is a
      word heuristic until findings carry a field for it.
    - Every open finding is listed in the PR body's one `<!-- pandastack:known-findings -->` block as
      `- <id>: <the ledger's title>`. The ledger decides; the body only discloses.
  - Under `"all"`, `listedFindings: true` is stricter than off: off, `"all"` merges any finished hunt and only
    records its open findings. Each policy merge's record lists the open findings it merged with.
  - The audit's deferral of autonomous release changes, below, still stands on this page. Wider use is the owner's
    decision.
- **Worktree reclaim list (proposed, S).** A read-only list that joins worktrees to active ownership and merge
  evidence. It keeps dirty, unknown and active trees.

## Measurement plan and how a grade moves

From audit section F. Baselines are the audit's. Everything else is proposed.

| Measure | Baseline at `092e62b` | How to compute |
|---|---|---|
| False success | P1: zero executed, one blocked file. P5: synthetic false claims 0/5 accepted | Known-bad accepted / all scheduled bad trials; blocked and inconclusive counts reported separately with the evaluable denominator |
| False alarm | P5: mock reference rejected 0/5. Real note: unknown | Good controls wrongly failed / all scheduled good trials; unsupported, stale and disputed outcomes reported separately |
| Independent completion | Unknown for notes. P7: full verified 0/2 (historical) | Correct eligible tasks without unplanned intervention / all eligible tasks; planned approvals counted separately |
| Human effort | Unknown | Correction count and median active review minutes per task from local reviewer events; queue and idle time excluded; missing events reported |
| Cost per verified completion | P7: $0.42 known plus unknown, zero full completions | Measured spend across all attempts including failed retries / independently verified completions; never impute missing spend or divide by zero |

**The pilot runs only after separate authorization.**
- **Controls first:** deterministic controls run with no models before anything else.
- **Design:** 6 scenarios × 2 repetitions × 2 arms = 24 attempts, plus 8 held-out confirmation attempts.
  One provider per campaign.
- **Caps:** at most 32 attempts including retries. At most 5 minutes and $3 per attempt, and $96 and 160
  worker minutes in total. If the caps cannot be enforced, it stays offline.
- **Stop rules:** isolation failure, a changed oracle, a provider refusal, unbounded spend, any false
  success, or two consecutive infrastructure failures.
- **Promotion:** never on missing pairs, a quality loss, new false alarms, unresolved disputes, or lower
  cost alone. Small counts are directional only.

**How a grade moves.**
- **To 3 (integrated).** A supported workflow selects the capability when relevant, consumes its result, and
  handles failure or missing evidence explicitly. A helper with no caller, or an optional preview, stays at 2.
- **To 4 (demonstrated).** Grade 3 plus repeatable, revision-linked evidence on representative tasks. That
  evidence includes failure and clean controls, with measured limits and measured human intervention. No grade
  4 without it.
- **Evidence.** A grade changes only with cited evidence under one of the labels above (O, Rcd, Sx, Doc, U).
  It must be tied to a revision. A source grade does not certify an installed copy.
- **Recording (proposed).** When an item lands, update its rows here with the new grade, label and revision.
  Keep the earlier grade in the commit history.

## What stays unchanged

Across every item:
- configured provider selection (no fallback)
- budgets
- approved isolation
- frozen tests and inputs
- independent verification
- human release authority

The audit also keeps these:
- independent assertions
- explicit partial outcomes
- exact-revision release authority
- the read-only QA auditor

**Deferred until evidence improves:**
- broad automatic exploration
- mandatory browser gates
- cross-model comparisons
- autonomous release changes
- historical or performance conclusions without comparable builds and measurements
