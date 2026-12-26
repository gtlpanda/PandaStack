// ci-optimizer CO-11 implementation tests: the edges the frozen acceptance file does not pin
// (a repository without commits, malformed tier records, an unnamed or multi-line workflow name
// and a null conclusion in the human ci line, linked state, an invalid autobuild.json, a nested
// autobuild.json root, treeStateAt agreeing with CO-07's treeState, and the help line).
// Offline: throwaway git repos and a private AUTOBUILD_STATE_HOME per test.
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CLI } from "../test-fixtures/project.mjs";
import { loadConfig } from "../lib/config.mjs";
import { ciStateDir } from "../lib/ci/state.mjs";
import { validationStatus } from "../lib/ci/status.mjs";
import { treeState, treeStateAt } from "../lib/ci/validate.mjs";

const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", LANG: "C",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid",
};
const MERGE_LINE = "merge: decided by the repository's required CI check";
const HEAD = "a".repeat(40);
const lines = (text) => text.split("\n").filter((line) => line !== "");

function tempDir(t, prefix = "ci-status-") {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd, ...args) {
  const r = spawnSync("git", ["-c", "init.defaultBranch=main", ...args], { cwd, env: { ...process.env, ...GIT_ENV }, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function writeFiles(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`);
  }
}

function repoWith(t, files, { commit = true } = {}) {
  const repo = tempDir(t);
  writeFiles(repo, files);
  git(repo, "init", "-q");
  if (commit) {
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "fixture");
  }
  return repo;
}

function ci(cwd, home, ...args) {
  const r = spawnSync(process.execPath, [CLI, "ci", ...args], { cwd, encoding: "utf8", env: { ...process.env, ...GIT_ENV, AUTOBUILD_STATE_HOME: home }, timeout: 120_000 });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

const env = (home) => ({ ...process.env, ...GIT_ENV, AUTOBUILD_STATE_HOME: home });

/** Writes one state file directly (status only reads, so tests seed what it reads). */
function seedState(repo, home, name, doc) {
  const dir = ciStateDir(repo, env(home));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(doc), { mode: 0o600 });
  return dir;
}

function attempt(headSha, over = {}) {
  return {
    provider: "import", runId: 7, attempt: 1, workflow: "test", workflowPath: "w.yml", event: "push", headSha, branch: "main",
    conclusion: "success", createdAt: "2026-11-22T10:00:00Z", startedAt: "2026-11-22T10:00:00Z", updatedAt: "2026-11-22T10:00:00Z", jobs: [],
    ...over,
  };
}

// ---------- module ----------

test("a null head (no commits) is never current, even against a record with a null head, and has no ci result", () => {
  const validation = { schemaVersion: 1, fast: { head: null, dirty: false, tier: "fast", ok: true, at: "x" }, full: null };
  const s = validationStatus({ root: "/r", head: null, dirty: false, validation, attempts: [attempt(null)] });
  assert.deepEqual(s.local.fast, { ok: true, at: "x", current: false, staleReason: "head-changed" });
  assert.equal(s.ci, null, "an attempt with a null headSha never matches a null head");
  assert.deepEqual(s.notes, ["NO_CI_RESULT_FOR_HEAD"]);
  assert.equal(s.advice, "run-fast");
});

test("malformed tier records count as absent instead of throwing", () => {
  for (const bad of ["yes", 1, [], { head: HEAD, dirty: false, ok: "true" }, { head: HEAD, dirty: false }]) {
    const s = validationStatus({ root: "/r", head: HEAD, dirty: false, validation: { schemaVersion: 1, fast: bad, full: bad }, attempts: [] });
    assert.deepEqual(s.local, { fast: null, full: null }, `record ${JSON.stringify(bad)}`);
    assert.equal(s.advice, "run-fast");
  }
  for (const validation of ["junk", [], 3]) {
    assert.deepEqual(validationStatus({ head: HEAD, dirty: false, validation, attempts: [] }).local, { fast: null, full: null }, `validation ${JSON.stringify(validation)}`);
  }
});

test("a record whose dirty flag is missing is never current", () => {
  const validation = { schemaVersion: 1, fast: { head: HEAD, tier: "fast", ok: true, at: "x" }, full: null };
  const s = validationStatus({ head: HEAD, dirty: false, validation, attempts: [] });
  assert.deepEqual(s.local.fast, { ok: true, at: "x", current: false, staleReason: "uncommitted-changes" });
});

test("a retry with equal startedAt supersedes its run by attempt number; a failure without startedAt is never proved older", () => {
  const same = "2026-11-22T10:00:00Z";
  const s = validationStatus({ head: HEAD, dirty: false, validation: null, attempts: [attempt(HEAD, { runId: 5, attempt: 1, conclusion: "failure" }), attempt(HEAD, { runId: 5, attempt: 2, conclusion: "success", startedAt: same })] });
  assert.equal(s.ci.attempt, 2);
  assert.equal(s.advice, "none");
  const nullStart = validationStatus({ head: HEAD, dirty: false, validation: null, attempts: [attempt(HEAD, { runId: 9, startedAt: null, conclusion: "failure" }), attempt(HEAD, { runId: 1, conclusion: "success" })] });
  assert.equal(nullStart.ci.runId, 9, "no start time proves run 1 later, so run 9's failure stands");
  assert.equal(nullStart.advice, "fix-failure");
});

// ---------- ci across workflows: a current failure outranks success elsewhere ----------

const at = (hour) => `2026-11-22T${String(hour).padStart(2, "0")}:00:00Z`;
/** One attempt for HEAD of the workflow at `workflowPath` (name: the path without .yml). */
const wf = (workflowPath, runId, conclusion, startedAt, over = {}) =>
  attempt(HEAD, { workflow: workflowPath?.replace(/\.yml$/, "") ?? null, workflowPath, runId, conclusion, startedAt, ...over });
const statusOf = (attempts, over = {}) => validationStatus({ head: HEAD, dirty: false, validation: null, attempts, ...over });
/** Asserts ci is the attempt `want` (by runId and attempt) and the advice; `label` names the case. */
function expectCi(s, want, advice, label) {
  assert.deepEqual([s.ci?.runId, s.ci?.attempt, s.ci?.conclusion], [want.runId, want.attempt, want.conclusion], `${label}: ci`);
  assert.equal(s.advice, advice, `${label}: advice`);
}

test("a required failure outranks an optional success in every order, tie and null startedAt", () => {
  const times = [[at(10), at(11)], [at(11), at(10)], [at(10), at(10)], [null, at(10)], [at(10), null], [null, null]];
  for (const [failAt, okAt] of times) {
    for (const [failRun, okRun] of [[1, 2], [2, 1]]) {
      const fail = wf("req.yml", failRun, "failure", failAt);
      const ok = wf("opt.yml", okRun, "success", okAt);
      for (const attempts of [[fail, ok], [ok, fail]]) {
        const before = JSON.stringify(attempts);
        expectCi(statusOf(attempts), fail, "fix-failure", `failure at ${failAt} run ${failRun}, success at ${okAt} run ${okRun}, ${attempts[0] === fail ? "failure" : "success"} listed first`);
        assert.equal(JSON.stringify(attempts), before, "the attempts are not mutated or reordered");
      }
    }
  }
});

test("a required run that did not pass (timed out, never started, cancelled, pending) outranks an optional success", () => {
  for (const conclusion of ["timed_out", "startup_failure", "cancelled", "action_required", "stale", null]) {
    for (const [reqAt, okAt] of [[at(10), at(11)], [at(10), at(10)], [null, at(10)]]) {
      const req = wf("req.yml", 1, conclusion, reqAt);
      const ok = wf("opt.yml", 2, "success", okAt);
      for (const attempts of [[req, ok], [ok, req]]) {
        const s = statusOf(attempts);
        expectCi(s, req, "run-fast", `${conclusion} at ${reqAt}, success at ${okAt}`);
      }
    }
  }
  const failure = wf("a.yml", 1, "failure", at(10));
  expectCi(statusOf([wf("b.yml", 2, "timed_out", at(11)), failure]), failure, "fix-failure", "a failure outranks a newer timeout");
  const timedOut = wf("a.yml", 1, "timed_out", at(10));
  expectCi(statusOf([wf("a.yml", 1, "success", at(11), { attempt: 2 }), timedOut]), wf("a.yml", 1, "success", at(11), { attempt: 2 }), "none", "a successful retry clears its own timeout");
});

test("skipped and neutral never block: they do not outrank a success, as GitHub counts them as passing", () => {
  for (const conclusion of ["skipped", "neutral"]) {
    const ok = wf("opt.yml", 2, "success", at(11));
    expectCi(statusOf([wf("req.yml", 1, conclusion, at(10)), ok]), ok, "none", `an older ${conclusion}`);
    const newest = wf("req.yml", 3, conclusion, at(12));
    expectCi(statusOf([ok, newest]), newest, "run-fast", `a newer ${conclusion} is the newest result, which is not a success`);
    const timedOut = wf("b.yml", 4, "timed_out", at(9));
    expectCi(statusOf([newest, ok, timedOut]), timedOut, "run-fast", `a timeout outranks a newer ${conclusion}`);
  }
});

test("with several failing workflows ci is the newest current failure, whatever succeeded later", () => {
  const a = wf("a.yml", 1, "failure", at(10));
  const b = wf("b.yml", 2, "failure", at(11));
  const c = wf("c.yml", 3, "success", at(12));
  for (const attempts of [[a, b, c], [c, b, a], [b, c, a]]) expectCi(statusOf(attempts), b, "fix-failure", "two failures, a newer success");
});

test("a newer attempt clears a failure only by proof: same run and higher attempt, or same path and later run start", () => {
  const other = wf("opt.yml", 1, "success", at(9));
  for (const startedAt of [at(11), at(10), at(9), null]) {
    const fail = wf("req.yml", 5, "failure", at(10));
    const retry = wf("req.yml", 5, "success", startedAt, { attempt: 2, workflowPath: null, workflow: null });
    // Both remaining attempts passed; newestFirst shows the dated one when the retry has no startedAt.
    expectCi(statusOf([fail, other, retry]), startedAt === null ? other : retry, "none", `same-run retry at ${startedAt}`);
  }
  const fail = wf("req.yml", 5, "failure", at(10));
  const rerun = wf("req.yml", 6, "success", at(11), { workflow: "renamed" });
  expectCi(statusOf([rerun, other, fail]), rerun, "none", "a later run of the same path");
  const first = wf("req.yml", 6, "failure", at(11));
  const nullRetry = wf("req.yml", 6, "failure", null, { attempt: 2 });
  expectCi(statusOf([wf("req.yml", 5, "success", at(10)), first, nullRetry]), nullRetry, "fix-failure", "a later run's retry without startedAt keeps its failure current: an unknown start proves nothing");
});

test("a successful retry of one failing workflow leaves the other workflow's failure", () => {
  const a = wf("a.yml", 1, "failure", at(10));
  const b = wf("b.yml", 2, "failure", at(11));
  expectCi(statusOf([a, b, wf("b.yml", 2, "success", at(12), { attempt: 2 })]), a, "fix-failure", "b retried");
  expectCi(statusOf([wf("a.yml", 3, "success", at(12)), b, a]), b, "fix-failure", "a rerun");
});

test("without a full proof the failure stands: each field missing, malformed, tied or cross-provider", () => {
  const sameRun = () => [wf("p.yml", 42, "failure", at(10)), wf("p.yml", 42, "success", at(11), { attempt: 2 })];
  const nextRun = () => [wf("p.yml", 41, "failure", at(10)), wf("p.yml", 42, "success", at(11))];
  expectCi(statusOf(sameRun()), sameRun()[1], "none", "proof: same run, higher attempt");
  expectCi(statusOf(nextRun()), nextRun()[1], "none", "proof: same path, later run");
  const bad = { missing: null, empty: "", number: 3, object: {} };
  const doubts = [
    ...Object.entries(bad).map(([k, v]) => [`provider ${k}`, { provider: v }, "both"]),
    ["another provider", { provider: "gitlab" }, "both"],
    ...Object.entries({ missing: null, text: "42", zero: 0, negative: -1, fraction: 41.5, unsafe: 2 ** 53 }).map(([k, v]) => [`runId ${k}`, { runId: v }, "both"]),
    ...Object.entries({ missing: null, text: "2", zero: 0, negative: -2, fraction: 1.5, unsafe: 2 ** 53, tied: 1 }).map(([k, v]) => [`attempt ${k}`, { attempt: v }, "sameRun"]),
    ["another path in the same run", { workflowPath: "q.yml" }, "sameRun"],
    ...Object.entries({ ...bad, other: "q.yml" }).map(([k, v]) => [`workflowPath ${k}`, { workflowPath: v }, "nextRun"]),
    ...Object.entries({
      missing: null, malformed: "yesterday", number: 5, impossible: "2026-02-30T12:00:00Z", offset: "2026-11-22T11:00:00+00:00",
      fraction: "2026-11-22T11:00:00.000Z", "date only": "2026-11-22", tied: at(10), earlier: at(9),
    }).map(([k, v]) => [`startedAt ${k}`, { startedAt: v }, "nextRun"]),
  ];
  for (const [label, change, where] of doubts) {
    for (const shape of where === "both" ? [sameRun, nextRun] : where === "sameRun" ? [sameRun] : [nextRun]) {
      for (const side of [0, 1]) {
        if (side === 0 && /^(attempt|startedAt) (tied|earlier)$/.test(label)) continue;
        const pair = shape();
        pair[side] = { ...pair[side], ...change };
        const s = statusOf(pair);
        assert.equal(s.ci?.conclusion, "failure", `${label} on the ${side ? "success" : "failure"} (${shape.name}): the failure stands`);
        assert.equal(s.advice, "fix-failure", `${label} on the ${side ? "success" : "failure"} (${shape.name}): advice`);
      }
    }
  }
  const unproved = [
    ["a retry run's first attempt without startedAt", [wf("p.yml", 41, "failure", at(10)), wf("p.yml", 42, "failure", null), wf("p.yml", 42, "success", at(12), { attempt: 2 })]],
    ["distinct paths sharing a name", [wf("a.yml", 1, "failure", at(10), { workflow: "ci" }), wf("b.yml", 2, "success", at(11), { workflow: "ci" })]],
    ["no paths, the same name", [wf(null, 1, "failure", at(10), { workflow: "req" }), wf(null, 2, "success", at(11), { workflow: "req" })]],
    ["no run ids, the same path", [wf("p.yml", null, "failure", at(10)), wf("p.yml", null, "success", at(11))]],
    ["run ids past 2^53 that parse equal (rounded import)", [wf("p.yml", 2 ** 53, "failure", at(11)), wf("p.yml", 2 ** 53, "success", at(10), { attempt: 2 })]],
    ["an impossible date on the later run", [wf("p.yml", 12, "failure", "2026-03-01T12:00:00Z"), wf("p.yml", 11, "success", "2026-02-30T12:00:00Z")]],
    ["a truncated first attempt: runs overlap", [wf("p.yml", 1, "success", at(11), { attempt: 2 }), wf("p.yml", 2, "failure", at(10)), wf("p.yml", 2, "failure", at(12), { attempt: 2 })]],
    ["another repository's run between upstream attempts", [wf("p.yml", 1, "failure", at(10)), wf("p.yml", 2, "success", at(11)), wf("p.yml", 1, "failure", at(12), { attempt: 2 })]],
    ["an earlier run with an attempt of unknown start", [wf("p.yml", 1, "failure", at(10)), wf("p.yml", 1, "failure", null, { attempt: 2 }), wf("p.yml", 2, "success", at(11))]],
  ];
  for (const [label, attempts] of unproved) assert.equal(statusOf(attempts).advice, "fix-failure", label);
});

test("attempts for other heads never mask or clear a failure at HEAD", () => {
  const OTHER = "b".repeat(40);
  const fail = wf("req.yml", 1, "failure", at(10));
  expectCi(statusOf([fail, attempt(OTHER, { runId: 2, workflowPath: "req.yml", conclusion: "success", startedAt: at(11) })]), fail, "fix-failure", "a success for the same workflow on another SHA");
  const ok = wf("opt.yml", 2, "success", at(10));
  expectCi(statusOf([ok, attempt(OTHER, { runId: 3, workflowPath: "req.yml", conclusion: "failure", startedAt: at(11) })]), ok, "none", "a failure on another SHA");
  const none = statusOf([fail], { head: null });
  assert.equal(none.ci, null);
  assert.deepEqual(none.notes, ["NO_CI_RESULT_FOR_HEAD"]);
  assert.deepEqual(statusOf([]).notes, ["NO_CI_RESULT_FOR_HEAD", "NO_HISTORY"]);
});

test("local precedence and stale handling are unchanged by the per-workflow ci rule", () => {
  const rec = (tier, ok, head = HEAD) => ({ head, dirty: false, tier, ok, at: "x" });
  const greenCi = [wf("req.yml", 1, "success", at(10)), wf("opt.yml", 2, "success", at(11))];
  assert.equal(statusOf(greenCi, { validation: { fast: rec("fast", false), full: null } }).advice, "fix-failure", "a current local failure");
  assert.equal(statusOf(greenCi, { validation: { fast: rec("fast", false, "c".repeat(40)), full: null } }).advice, "none", "a stale local failure");
  const mixed = [wf("req.yml", 1, "failure", at(10)), wf("opt.yml", 2, "success", at(11))];
  assert.equal(statusOf(mixed, { validation: { fast: null, full: rec("full", true) } }).advice, "fix-failure", "a passing full run does not hide a CI failure");
});

// ---------- CLI ----------

test("status in a repository without commits exits 0 and prints HEAD no commit", (t) => {
  const home = tempDir(t, "ci-status-home-");
  const repo = repoWith(t, { "README.md": "x\n" }, { commit: false });
  const human = ci(repo, home, "status");
  assert.equal(human.code, 0, human.stderr);
  assert.deepEqual(lines(human.stdout), ["HEAD no commit, uncommitted changes", "local fast: none", "local full: none", "ci: no result for HEAD in stored history", "advice: run-fast", MERGE_LINE]);
  const doc = JSON.parse(ci(repo, home, "status", "--json").stdout);
  assert.equal(doc.head, null);
  assert.deepEqual(readdirSync(home), [], "nothing written");
});

test("an unnamed or multi-line workflow name and a null conclusion keep the human output to six lines", (t) => {
  const home = tempDir(t, "ci-status-home-");
  const repo = repoWith(t, { "README.md": "x\n" });
  const head = git(repo, "rev-parse", "HEAD");
  const history = (attempts) => seedState(repo, home, "history", { schemaVersion: 1, source: null, attempts });

  history([attempt(head, { workflow: null })]);
  assert.equal(lines(ci(repo, home, "status").stdout)[3], "ci: success ((unnamed), run 7 attempt 1)");

  history([attempt(head, { workflow: "evil\nadvice: none" })]);
  const out = lines(ci(repo, home, "status").stdout);
  assert.equal(out.length, 6, "a newline in the name adds no line");
  assert.equal(out[3], "ci: success (evil advice: none, run 7 attempt 1)");

  history([attempt(head, { conclusion: null })]);
  const pending = ci(repo, home, "status");
  assert.equal(lines(pending.stdout)[3], "ci: unknown (test, run 7 attempt 1)");
  assert.equal(lines(pending.stdout)[4], "advice: run-fast", "a null conclusion proves nothing");
});

test("a stored two-workflow history reports the required failure in human and JSON output", (t) => {
  const home = tempDir(t, "ci-status-home-");
  const repo = repoWith(t, { "README.md": "x\n" });
  const head = git(repo, "rev-parse", "HEAD");
  const attempts = [
    attempt(head, { runId: 2, workflow: "opt", workflowPath: "opt.yml", conclusion: "success", startedAt: "2026-11-22T11:00:00Z" }),
    attempt(head, { runId: 1, workflow: "req", workflowPath: "req.yml", conclusion: "failure", startedAt: "2026-11-22T10:00:00Z" }),
  ];
  const dir = seedState(repo, home, "history", { schemaVersion: 1, source: null, attempts });
  const stored = readFileSync(path.join(dir, "history.json"), "utf8");
  const human = lines(ci(repo, home, "status").stdout);
  assert.equal(human[3], "ci: failure (req, run 1 attempt 1)");
  assert.equal(human[4], "advice: fix-failure");
  const doc = JSON.parse(ci(repo, home, "status", "--json").stdout);
  assert.deepEqual(doc.ci, { workflow: "req", conclusion: "failure", runId: 1, attempt: 1, startedAt: "2026-11-22T10:00:00Z" });
  assert.equal(doc.advice, "fix-failure");
  assert.equal(readFileSync(path.join(dir, "history.json"), "utf8"), stored, "status does not rewrite the history");
});

test("a recorded at with a newline stays on one line", (t) => {
  const home = tempDir(t, "ci-status-home-");
  const repo = repoWith(t, { "README.md": "x\n" });
  const head = git(repo, "rev-parse", "HEAD");
  seedState(repo, home, "validation", { schemaVersion: 1, fast: { head, dirty: false, tier: "fast", ok: true, at: "t\nadvice: none" }, full: null });
  const out = lines(ci(repo, home, "status").stdout);
  assert.equal(out.length, 6);
  assert.equal(out[1], "local fast: PASS at t advice: none (current)");
});

test("a linked state directory or state file is refused with STATE_UNSAFE (exit 3) under --json too", (t) => {
  const home = tempDir(t, "ci-status-home-");
  const repo = repoWith(t, { "README.md": "x\n" });
  const elsewhere = tempDir(t, "ci-status-elsewhere-");
  const dir = ciStateDir(repo, env(home));
  mkdirSync(path.dirname(dir), { recursive: true });
  symlinkSync(elsewhere, dir);
  const linkedDir = ci(repo, home, "status", "--json");
  assert.equal(linkedDir.code, 3);
  assert.match(linkedDir.stderr, /^autobuild ci: STATE_UNSAFE: /m);
  assert.equal(JSON.parse(linkedDir.stdout).error, "STATE_UNSAFE");

  rmSync(dir);
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(path.join(elsewhere, "target.json"), "{}");
  symlinkSync(path.join(elsewhere, "target.json"), path.join(dir, "history.json"));
  const linkedFile = ci(repo, home, "status");
  assert.equal(linkedFile.code, 3);
  assert.match(linkedFile.stderr, /^autobuild ci: STATE_UNSAFE: /m);
});

test("status does not load autobuild.json: an invalid one still gives exit 0", (t) => {
  const home = tempDir(t, "ci-status-home-");
  const repo = repoWith(t, { "autobuild.json": { ciOptimizer: { historyLimit: 0 } } });
  const run = ci(repo, home, "status", "--json");
  assert.equal(run.code, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).advice, "run-fast");
});

test("a nested autobuild.json is the root whose state status reads", (t) => {
  const home = tempDir(t, "ci-status-home-");
  const repo = repoWith(t, { "app/autobuild.json": { gate: [] }, "README.md": "x\n" });
  const head = git(repo, "rev-parse", "HEAD");
  const app = path.join(repo, "app");
  seedState(app, home, "validation", { schemaVersion: 1, fast: { head, dirty: false, tier: "fast", ok: true, at: "x" }, full: null });
  assert.equal(JSON.parse(ci(app, home, "status", "--json").stdout).advice, "run-full", "run from the nested project");
  assert.equal(JSON.parse(ci(repo, home, "status", "--json").stdout).advice, "run-fast", "the top level has its own (empty) state");
});

test("treeStateAt applies CO-07's treeState rule: clean, ignored, untracked and modified", (t) => {
  const repo = repoWith(t, {
    "autobuild.json": { frozen: [], gate: [{ name: "noop", command: "true" }], ciParityOptOut: "test fixture" },
    "features.json": { schemaVersion: 1, features: [] },
    "PROGRESS.md": "# p\n",
    ".gitignore": "logs/\n.harness/\nignored.txt\n",
    "a.txt": "a\n",
  });
  const config = loadConfig(repo);
  const both = () => {
    const at = treeStateAt(repo, { ...process.env, ...GIT_ENV });
    assert.deepEqual(at, treeState(config), "treeStateAt and treeState agree");
    return at;
  };
  assert.deepEqual(both(), { head: git(repo, "rev-parse", "HEAD"), dirty: false });
  writeFileSync(path.join(repo, "ignored.txt"), "x\n");
  assert.equal(both().dirty, false, "an ignored file is not a change");
  writeFileSync(path.join(repo, "new.txt"), "x\n");
  assert.equal(both().dirty, true, "an untracked file is a change");
  rmSync(path.join(repo, "new.txt"));
  writeFileSync(path.join(repo, "a.txt"), "edited\n");
  assert.equal(both().dirty, true, "a modified file is a change");
});

test("treeStateAt outside a repository reports no head and dirty", (t) => {
  const dir = tempDir(t, "ci-status-nogit-");
  assert.deepEqual(treeStateAt(dir, { ...process.env, ...GIT_ENV, GIT_CEILING_DIRECTORIES: path.dirname(dir) }), { head: null, dirty: true });
});

test("the help lists ci status", () => {
  const r = spawnSync(process.execPath, [CLI, "help"], { encoding: "utf8" });
  assert.match(`${r.stdout}${r.stderr}`, /autobuild ci status \[--json\]/);
});
