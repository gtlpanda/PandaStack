// Ctrl-C reaches the running gate step as well as the loop, so once it came no result of that gate counts. That holds
// too when the loop had already been asked to stop (`kill <pid>`, `autobuild stop`) while an earlier step ran.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { CLI, loopEnv, project } from "../test-fixtures/project.mjs";

/** Runs the loop as a terminal does, in a process group of its own; returns its log and what the run left behind. */
function runLoop(root) {
  const home = path.join(root, ".harness", "home"), scriptFile = path.join(root, ".harness-script.json"), logs = path.join(root, "logs");
  mkdirSync(home, { recursive: true });
  writeFileSync(scriptFile, JSON.stringify([{ build: "F-1" }]));
  spawnSync(process.execPath, [CLI, "run"], { cwd: root, env: { ...loopEnv(scriptFile), HOME: home }, stdio: "ignore", detached: true, timeout: 60_000, killSignal: "SIGKILL" });
  const feedbackFile = path.join(root, ".harness", "gate-feedback.json");
  return {
    log: readdirSync(logs).filter((name) => name.startsWith("loop-")).map((name) => readFileSync(path.join(logs, name), "utf8")).join("\n"),
    feedback: existsSync(feedbackFile) ? readFileSync(feedbackFile, "utf8") : "",
    passes: JSON.parse(readFileSync(path.join(root, "features.json"), "utf8")).features[0].passes,
    subjects: execFileSync("git", ["-C", root, "log", "--format=%s"], { encoding: "utf8" }),
  };
}

for (const exitCode of [1, 0]) test(`Ctrl-C after a SIGTERM to the loop: a gate step that answers it with exit ${exitCode} is not judged`, (t) => {
  const root = project(["F-1"]);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const loopPid = `$(cat "${root}/.harness/loop.pid")`, sent = path.join(root, ".harness", "sent");
  const config = path.join(root, "autobuild.json");
  writeFileSync(config, JSON.stringify({
    ...JSON.parse(readFileSync(config, "utf8")), claudeGate: "host", gateCache: true, gateConcurrency: 1,
    // One signal per step: the loop has the first before it starts the second step, so their order is fixed.
    gate: [
      { name: "kill the loop", command: `kill -TERM ${loopPid}; echo TERM >> "${sent}"` },
      { name: "press Ctrl-C", command: `if grep -q INT "${sent}"; then echo AGAIN >> "${sent}"; exit 0; fi; trap 'exit ${exitCode}' INT; echo INT >> "${sent}"; echo CUT-OFF; kill -INT -- -${loopPid}; exit ${exitCode}` },
    ],
  }, null, 2));
  execFileSync("git", ["-C", root, "commit", "-qam", "config"]);

  const { log, feedback, passes, subjects } = runLoop(root);
  assert.match(readFileSync(sent, "utf8"), /^TERM\nINT\n/, log);
  assert.equal(feedback, "", `BUGHUNT-F5 the step that Ctrl-C cut off is saved as a gate failure\n${log}`);
  assert.doesNotMatch(subjects, /fails the gate/, `BUGHUNT-F5 the feature is recorded as failing a gate that Ctrl-C cut off\n${log}`);
  assert.equal(passes, false, `BUGHUNT-F5 the feature stays passed by a gate that Ctrl-C cut off\n${log}`);

  assert.equal(runLoop(root).passes, true);
  assert.match(readFileSync(sent, "utf8"), /AGAIN/, "the next run takes the step from the gate's memory");
});
