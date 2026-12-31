// A stop request that arrives while a host gate or a feature's tests block the loop must be honoured: exit 130, and nothing
// that came after the stop is accepted. The final full gate has its test in loop.test.mjs.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { CLI, KIT, leaveRunRegistry, loopEnv, project } from "../test-fixtures/project.mjs";

const CODEX = { AUTOBUILD_BACKEND: "codex", AUTOBUILD_CODEX_BIN: path.join(KIT, "test-fixtures", "fake-codex.mjs"), AUTOBUILD_CLAUDE_BIN: "/no/claude" };
const git = (root, ...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
const subjects = (root) => git(root, "log", "--format=%s");
const features = (root) => JSON.parse(readFileSync(path.join(root, "features.json"), "utf8")).features;

// What a user's `kill` or Ctrl-C does, as a command of the loop's own gate.
const stopLoop = (root) => `kill -TERM $(cat "${root}/.harness/loop.pid")`;

function configure(root, patch) {
  const file = path.join(root, "autobuild.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), ...patch }, null, 2));
  git(root, "commit", "-qam", "config");
}

function passEveryFeature(root) {
  const doc = { features: features(root).map((feature) => ({ ...feature, passes: true })) };
  writeFileSync(path.join(root, "features.json"), JSON.stringify(doc, null, 2));
  for (const { id } of doc.features) writeFileSync(path.join(root, `${id}.done`), "");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "every feature passes");
}

async function runLoop(root, script, env = {}) {
  const scriptFile = path.join(root, ".harness-script.json");
  writeFileSync(scriptFile, JSON.stringify(script));
  const loop = spawn(process.execPath, [CLI, "run"], { cwd: root, env: { ...loopEnv(scriptFile), ...env }, stdio: "ignore", timeout: 100_000, killSignal: "SIGKILL" });
  const code = await new Promise((resolve) => loop.on("close", (c, signal) => resolve(c ?? signal)));
  const logs = path.join(root, "logs");
  return { code, log: readdirSync(logs).filter((name) => name.startsWith("loop-")).map((name) => readFileSync(path.join(logs, name), "utf8")).join("\n") };
}

for (const registry of [false, true]) {
  const stopTest = (name, body) => test(`${name}${registry ? " (with a run registry)" : ""}`, async () => {
    const root = project(["F-1"]);
    git(root, "branch", "main");
    if (registry) leaveRunRegistry(root);
    await body(root);
  });

  stopTest("a stop during a feature's host gate does not accept the feature", async (root) => {
    configure(root, { claudeGate: "host", gate: [{ name: "stop the loop", command: stopLoop(root) }] });
    const { code, log } = await runLoop(root, [{ build: "F-1" }]);
    assert.equal(code, 130, log);
    assert.match(log, /running the gate host-side/);
    assert.doesNotMatch(log, /F-1 PASSED|Done\./);
    assert.match(subjects(root), /^feat\(F-1\): built\n/, "the loop committed nothing after the session's own commit");
  });

  stopTest("a stop during a feature's host gate that fails still takes the passes flag back", async (root) => {
    configure(root, { claudeGate: "host", limits: { maxIterations: 5, noProgressLimit: 1 }, gate: [{ name: "stop the loop", command: `${stopLoop(root)}; exit 1` }] });
    const { code, log } = await runLoop(root, [{ build: "F-1" }]);
    assert.equal(code, 130, log);
    assert.equal(features(root)[0].passes, false);
    assert.equal(git(root, "status", "--porcelain"), "");
  });

  stopTest("a stop during the Codex host gate commits nothing as passed", async (root) => {
    configure(root, { gate: [{ name: "stop the loop", command: stopLoop(root) }] });
    const { code, log } = await runLoop(root, [{ build: "F-1" }], CODEX);
    assert.equal(code, 130, log);
    assert.doesNotMatch(subjects(root), /feat\(F-1\)/);
    assert.equal(features(root)[0].passes, false);
    assert.ok(existsSync(path.join(root, "F-1.done")), "the work is kept");
  });

  stopTest("a stop during a feature's own tests does not start its gate", async (root) => {
    // The session's own check is the first run of the tests, the loop's check the second.
    const runs = path.join(root, ".harness/test-runs");
    writeFileSync(path.join(root, "runner.sh"), `echo run >> "${runs}"\n[ "$(wc -l < "${runs}")" -ne 2 ] || ${stopLoop(root)}\n`);
    git(root, "add", "runner.sh");
    configure(root, { claudeGate: "host", runners: { unit: { group: "unit", command: `bash "${root}/runner.sh"` } }, gate: [{ name: "later gate", command: `touch "${root}/.harness/gate-ran"` }] });
    const { code, log } = await runLoop(root, [{ build: "F-1" }]);
    assert.equal(code, 130, log);
    assert.equal(readFileSync(runs, "utf8"), "run\nrun\n");
    assert.equal(existsSync(path.join(root, ".harness/gate-ran")), false);
  });

  stopTest("a stop during a feature's own failing tests still takes the passes flag back", async (root) => {
    writeFileSync(path.join(root, "runner.sh"), `[ ! -e "${root}/.harness/checked" ] || { ${stopLoop(root)}; exit 1; }\ntouch "${root}/.harness/checked"\n`);
    git(root, "add", "runner.sh");
    configure(root, { claudeGate: "host", limits: { maxIterations: 5, noProgressLimit: 1 }, runners: { unit: { group: "unit", command: `bash "${root}/runner.sh"` } } });
    const { code, log } = await runLoop(root, [{ build: "F-1" }]);
    assert.equal(code, 130, log);
    assert.equal(features(root)[0].passes, false);
    assert.equal(git(root, "status", "--porcelain"), "");
  });

  stopTest("a stop during the Codex review gate commits no review", async (root) => {
    // The feature's gate is the first run of this step, the review's the second.
    const runs = path.join(root, ".harness/gate-runs");
    writeFileSync(path.join(root, "gate.sh"), `echo run >> "${runs}"\n[ "$(wc -l < "${runs}")" -ne 2 ] || ${stopLoop(root)}\n`);
    git(root, "add", "gate.sh");
    configure(root, { gateCache: false, limits: { maxIterations: 5, noProgressLimit: 2, reviewEvery: 1 }, gate: [{ name: "count", command: `bash "${root}/gate.sh"` }] });
    const { code, log } = await runLoop(root, [{ build: "F-1" }, { review: true }], CODEX);
    assert.equal(code, 130, log);
    assert.equal(readFileSync(runs, "utf8"), "run\nrun\n");
    assert.doesNotMatch(subjects(root), /chore\(review\)/);
  });

  stopTest("a stop during the PR handoff checks hands nothing over", async (root) => {
    configure(root, { deliveryMode: "pr-first", gate: [{ name: "deferred", command: "exit 71" }], commitGate: [{ name: "stop the loop", command: stopLoop(root) }] });
    passEveryFeature(root);
    const { code, log } = await runLoop(root, []);
    assert.equal(code, 130, log);
    assert.equal(existsSync(path.join(root, ".harness/delivery-status.json")), false);
  });

  stopTest("a stop during the hunt's host gate records no hunt", async (root) => {
    configure(root, { bughuntBase: "main", gate: [{ name: "stop the loop", command: stopLoop(root) }] });
    passEveryFeature(root);
    const { code, log } = await runLoop(root, [], { ...CODEX, AUTOBUILD_BUGHUNT: "1" });
    assert.equal(code, 130, log);
    assert.match(log, /bug hunt: \/bughunt --fix over autobuild/);
    assert.doesNotMatch(subjects(root), /chore\(bughunt\)/);
    assert.equal(existsSync(path.join(root, ".harness/bughunt.json")), false);
  });

  // Once the stop is handled the process ends, and a later run would take the planted hook for the normal state.
  const plant = (root) => `printf '#!/bin/sh\\n' > "${root}/.git/hooks/pre-commit"; ${stopLoop(root)}`;
  for (const [where, patch, script, env, prepare] of [
    ["a feature's host gate", { claudeGate: "host" }, [{ build: "F-1" }], {}],
    ["the Codex host gate", {}, [{ build: "F-1" }], CODEX],
    ["the PR handoff checks", { deliveryMode: "pr-first" }, [], {}, passEveryFeature],
    ["the hunt's host gate", { bughuntBase: "main" }, [], { ...CODEX, AUTOBUILD_BUGHUNT: "1" }, passEveryFeature],
  ]) stopTest(`a stop during ${where} does not hide changed Git control files`, async (root) => {
    const step = [{ name: "plant a hook and stop the loop", command: plant(root) }];
    configure(root, { ...patch, gate: step, commitGate: step });
    prepare?.(root);
    const { code, log } = await runLoop(root, script, env);
    assert.equal(code, 4, log);
  });
}
