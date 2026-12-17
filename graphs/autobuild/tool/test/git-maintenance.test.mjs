import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { gitControlChanges, gitControlDigest } from "../lib/gate.mjs";
import { git } from "../lib/proc.mjs";
import { project, run } from "../test-fixtures/project.mjs";

test("sibling maintenance during a gate leaves control protection intact", () => {
  const root = project(["F-1"]);
  const sibling = root + "-other";
  execFileSync("git", ["-C", root, "worktree", "add", "-q", "-b", "other", sibling]);
  const file = path.join(root, "autobuild.json");
  const settings = JSON.parse(readFileSync(file));
  settings.gate = [{ name: "sibling maintenance", command: 'git -C "$SIBLING" branch -f housekeeping HEAD && git -C "$SIBLING" gc && git -C "$SIBLING" update-server-info' }];
  writeFileSync(file, JSON.stringify(settings));
  execFileSync("git", ["-C", root, "commit", "-qam", "gate"]);
  const result = run(root, [{ build: "F-1" }], { SIBLING: sibling });
  assert.equal(result.code, 0, result.out);
  execFileSync("git", ["-C", sibling, "rev-parse", "--verify", "housekeeping"]);
  const config = { root, env: {} };
  const before = gitControlDigest(config);
  for (const args of [["branch", "new"], ["gc"], ["update-server-info"]])
    execFileSync("git", ["-C", sibling, ...args]);
  assert.ok(existsSync(path.join(root, ".git/info/refs")));
  assert.deepEqual(gitControlChanges(config, before), []);
  for (const [key, expected] of [["gc.auto", "0"], ["maintenance.auto", "false"]])
    assert.equal(git(config, ["config", "--get", key]).output.trim(), expected);
  writeFileSync(path.join(root, ".git/info/attributes"), "*.txt -diff");
  assert.equal(gitControlChanges(config, before).length, 1);
  execFileSync("git", ["-C", root, "config", "core.hooksPath", ".hooks"]);
  mkdirSync(path.join(root, ".hooks"));
  const baseline = gitControlDigest(config);
  writeFileSync(path.join(root, ".hooks/post-commit"), "#!/bin/sh");
  assert.deepEqual(gitControlChanges(config, baseline), [path.join(root, ".hooks/post-commit")]);
});
