// Ctrl-C drops the gate's memory on the way out. A memory file that cannot be removed (a read-only state home, a folder an
// earlier sudo run created) must not change how the stopped run ends: exit 130, and no loop.pid left.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { cacheFile } from "../lib/gate-cache.mjs";
import { CLI, loopEnv, project } from "../test-fixtures/project.mjs";

test("Ctrl-C during a session ends the run with 130 and no loop.pid when the gate cache cannot be removed", (t) => {
  const root = project(["F-1"]);
  const harness = path.join(root, ".harness"), logs = path.join(root, "logs"), pidFile = path.join(harness, "loop.pid");
  const home = path.join(harness, "home"), stateHome = path.join(harness, "state-home");
  mkdirSync(home, { recursive: true });

  const cache = cacheFile({ root }, { AUTOBUILD_STATE_HOME: stateHome }), cacheDir = path.dirname(cache);
  mkdirSync(cacheDir, { recursive: true });
  t.after(() => {
    chmodSync(cacheDir, 0o755);
    rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(cache, JSON.stringify({ version: 1, root, passes: {}, durations: {}, lastFailed: [] }));
  chmodSync(cacheDir, 0o555);
  assert.throws(() => accessSync(cacheDir, constants.W_OK), "this test needs a user that a read-only folder stops (not root)");

  // The builder session: it presses Ctrl-C on the loop, then runs until the loop ends it.
  const session = path.join(harness, "session.sh");
  writeFileSync(session, `#!/bin/bash\nkill -INT "$(cat "${pidFile}")"\nexec sleep 60\n`, { mode: 0o755 });

  const env = { ...loopEnv(path.join(root, ".harness-script.json")), HOME: home, AUTOBUILD_STATE_HOME: stateHome, AUTOBUILD_CLAUDE_BIN: session };
  const run = spawnSync(process.execPath, [CLI, "run"], { cwd: root, env, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" });
  const log = readdirSync(logs).filter((name) => name.startsWith("loop-")).map((name) => readFileSync(path.join(logs, name), "utf8")).join("\n");
  const output = `${log}\n${run.stderr}`;

  assert.match(log, /preflight OK[\s\S]*interrupted; stopping the running session/, output);
  assert.equal(run.status, 130, `BUGHUNT-F6 a gate cache that cannot be removed replaces the exit code of a run stopped with Ctrl-C\n${output}`);
  assert.equal(existsSync(pidFile), false, `BUGHUNT-F6 a gate cache that cannot be removed leaves loop.pid behind after Ctrl-C\n${output}`);
});
