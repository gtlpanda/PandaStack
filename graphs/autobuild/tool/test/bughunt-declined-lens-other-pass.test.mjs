// A Codex hunt that was declined a lens and then hit a usage limit leaves no bughunt.json. When another provider's full
// hunt passes at the same commit afterwards, the next `autobuild run` on Codex must use that pass: Codex is not asked
// for the declined lens again there, so a new Codex hunt could only replace the pass with an uncovered lens.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { project, run, KIT } from "../test-fixtures/project.mjs";
import { readLedger, saveRun, writeLedger } from "../../../../core/skills/findings/findings.mjs";
import { reviewStatus } from "../../../hunt/skills/bughunt/review-status.mjs";

const INTAKE = path.resolve(KIT, "../../hunt/skills/bughunt/intake.mjs");
const git = (root, ...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();

/** The kit's fake codex, except that it declines the security hunter, and in "limited" mode every other hunter hits the usage limit. */
function decliningCodex(dir) {
  const bin = path.join(dir, "declining-codex.mjs");
  writeFileSync(bin, `#!/usr/bin/env node
const label = process.env.PANDASTACK_HUNT_LABEL || "";
const fail = message => { console.log(JSON.stringify({ type: "turn.failed", error: { message } })); process.exit(1); };
if (label === "hunt: security") fail("This content was flagged for possible cybersecurity risk.");
if (label.startsWith("hunt: ") && process.env.FAKE_HUNT_MODE === "limited") fail("You've hit your usage limit");
await import(${JSON.stringify(pathToFileURL(path.join(KIT, "test-fixtures", "fake-codex.mjs")).href)});
`, { mode: 0o755 });
  return bin;
}

/** A finished /bughunt by another provider at HEAD: its own intake, every routed lens covered, nothing found. */
function otherProviderPasses(root) {
  const out = execFileSync(process.execPath, [INTAKE, root, "--branch", "autobuild", "--base", "main"], { cwd: root, encoding: "utf8" });
  const intakeFile = out.split("\n")[0].trim();
  const intake = JSON.parse(readFileSync(intakeFile, "utf8"));
  const lenses = intake.lenses.routed;
  assert.ok(lenses.includes("security"), "the change routes the security lens");
  const file = path.join(path.dirname(intakeFile), "ledger.json");
  const result = {
    status: "done", mode: "discover", head: intake.target.head, findings: [], routing: { lenses, skipped: [] },
    coverage: lenses.map((lens) => ({ lens, status: "covered", areas: 1, note: "" })),
  };
  writeLedger(file, saveRun(readLedger(file, intake.key), intake, result, new Date().toISOString()));
}

test("after an unfinished Codex hunt that declined a lens, another provider's pass at that commit is used", (t) => {
  const root = project(["F-1"]);
  const bin = mkdtempSync(path.join(tmpdir(), "declining-codex-"));
  t.after(() => { for (const dir of [root, bin]) rmSync(dir, { recursive: true, force: true }); });
  git(root, "branch", "main");
  const configFile = path.join(root, "autobuild.json");
  writeFileSync(configFile, JSON.stringify({ ...JSON.parse(readFileSync(configFile, "utf8")), bughuntBase: "main" }));
  git(root, "commit", "-qam", "config");
  const env = { AUTOBUILD_BACKEND: "codex", AUTOBUILD_CODEX_BIN: decliningCodex(bin), AUTOBUILD_CLAUDE_BIN: "/no/claude", AUTOBUILD_BUGHUNT: "1" };

  const build = { build: "F-1", files: { "src/session.js": "export function session() { return 0; }\n" } };
  const first = run(root, [build], { ...env, FAKE_HUNT_MODE: "limited" });
  assert.equal(first.code, 8, first.out);
  assert.match(first.out, /Codex declined hunt: security/);
  assert.equal(existsSync(path.join(root, ".harness", "bughunt.json")), false, "an unfinished hunt leaves no record");

  otherProviderPasses(root);
  const passed = reviewStatus(root, "HEAD", { base: "main" });
  assert.deepEqual([passed.hunted, passed.disposition], [true, "pass"], JSON.stringify(passed));

  const second = run(root, [], env);
  const after = reviewStatus(root, "HEAD", { base: "main" });
  assert.equal(after.disposition, "pass",
    `BUGHUNT-F2 autobuild set another provider's pass aside for a Codex hunt with a declined lens: ${JSON.stringify(after)}\n${second.out}`);
  assert.equal(second.code, 0, `BUGHUNT-F2 autobuild did not use another provider's pass at this commit:\n${second.out}`);
});
