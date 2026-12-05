// `autobuild check` with no --feature falls back to the last builder session's feature. A session
// left by a run on another features file must not make every check fail with "Unknown feature id".
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { CLI, head, project } from "../test-fixtures/project.mjs";

function fixture(t, featureId) {
  const root = project(["current"]);
  const state = mkdtempSync(path.join(tmpdir(), "autobuild-state-"));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(state, { recursive: true, force: true }); });
  mkdirSync(path.join(root, ".harness"), { recursive: true });
  writeFileSync(path.join(root, ".harness", "session.json"), JSON.stringify({ role: "builder", featureId, baseSha: head(root), stopAttempts: 0 }));
  const check = (...args) => spawnSync(process.execPath, [CLI, "check", ...args], {
    cwd: root, encoding: "utf8", timeout: 20000, env: { ...process.env, AUTOBUILD_STATE_HOME: state },
  });
  return { root, check };
}

test("check: a session feature that is still in the features file is still checked", (t) => {
  const { check } = fixture(t, "current");
  const r = check();
  // `current` is unbuilt (no current.done), so its own acceptance test fails the gate.
  assert.equal(r.status, 1, `${r.stdout}${r.stderr}`);
  assert.match(r.stdout, /GATE: FAIL/);
  assert.doesNotMatch(r.stderr, /ignoring the last session/);
});

test("check: a session feature missing from the features file is ignored with a note, not an error", (t) => {
  const { check } = fixture(t, "GONE-1");
  const r = check();
  assert.doesNotMatch(r.stderr, /Unknown feature id/);
  assert.match(r.stderr, /note: ignoring the last session's feature GONE-1: it is not in features\.json/);
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  assert.match(r.stdout, /GATE: PASS/);
});

test("check: an explicit --feature that does not exist still fails loudly", (t) => {
  const { check } = fixture(t, "current");
  const r = check("--feature", "GONE-1");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Unknown feature id: GONE-1/);
});
