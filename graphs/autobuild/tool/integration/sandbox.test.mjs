// Run explicitly on Linux with the two preloaded images documented in README.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { CLI, project } from "../test-fixtures/project.mjs";

function fixture(id) {
  const root = project(["F-1"]);
  const file = root + "/autobuild.json";
  const sql = "psql -XqAt -h 127.0.0.1 -p 55462 -U postgres -d postgres -v ON_ERROR_STOP=1";
  const config = JSON.parse(readFileSync(file));
  Object.assign(config, {
    claudeBin: "/project/tests/session", bughunt: false,
    services: [{ name: "postgres", image: "docker.io/pgvector/pgvector:pg17",
      env: { POSTGRES_PASSWORD_FILE: "/run/secrets/EXAMPLE_DB" }, secrets: { EXAMPLE_DB: "AB_TESTPW" },
      args: ["postgres", "-p", "55462"], listen: 55462, shmSize: "1g",
      ready: ["pg_isready", "-h", "127.0.0.1", "-p", "55462", "-U", "postgres"] }],
    gate: [{ name: "private database", command: `test "$(PGPASSWORD=fixture ${sql} -c 'select id from marker')" = ${id} && test "$(cat /tmp/marker)" = ${id}` }],
  });
  writeFileSync(file, JSON.stringify(config));
  writeFileSync(root + "/tests/session", `#!/bin/bash
set -eu
PGPASSWORD=fixture ${sql} -c "create table marker(id int); insert into marker values(${id})"
echo ${id} >/tmp/marker
touch logs/ready
until test -f logs/go; do sleep .1; done
export FAKE_CLAUDE_SCRIPT=/project/.harness-script.json
exec node /kit/graphs/autobuild/tool/test-fixtures/fake-claude.mjs "$@"
`, { mode: 0o755 });
  writeFileSync(root + "/.harness-script.json", '[{"build":"F-1"}]');
  execFileSync("git", ["-C", root, "add", "-A"]);
  execFileSync("git", ["-C", root, "commit", "-qm", "fixture"]);
  return root;
}

function launch(root, flags = []) {
  const child = spawn(process.execPath, [CLI, "run", "--backend", "claude", ...flags], {
    cwd: root, stdio: "inherit", env: { PATH: process.env.PATH, HOME: process.env.HOME,
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
      AB_TESTPW: "fixture" },
  });
  const done = new Promise(resolve => child.once("exit", resolve));
  return { child, done, root, go: () => writeFileSync(root + "/logs/go", "") };
}
async function ready(run) {
  for (let i = 0; i < 600; i++) {
    assert.equal(run.child.exitCode, null);
    if (existsSync(run.root + "/logs/ready")) return;
    await delay(150);
  }
  assert.fail("session did not reach database barrier");
}

test("two simultaneous hard-coded Postgres loops pass their own gates", async t => {
  const runs = [launch(fixture(11)), launch(fixture(22))];
  t.after(() => runs.forEach(r => r.child.kill()));
  await Promise.all(runs.map(ready));
  runs.forEach(r => r.go());
  assert.deepEqual(await Promise.all(runs.map(r => r.done)), [0, 0]);
});

test("SIGKILL reaps just the dead loop and the checkout resumes", async t => {
  const killed = launch(fixture(31)), sibling = launch(fixture(32));
  const runs = [killed, sibling];
  t.after(() => runs.forEach(r => r.child.kill()));
  await Promise.all(runs.map(ready));
  const podFor = root => JSON.parse(execFileSync("python3", ["-c", `
import sqlite3,json,pathlib,sys
db=sqlite3.connect(pathlib.Path.home()/".local/state/pandastack/autobuild/runs.db")
print(json.dumps(db.execute("select pod from runs where root=?", (sys.argv[1],)).fetchone()))
`, root]))?.[0];
  const dead = podFor(killed.root), live = podFor(sibling.root);
  assert.ok(dead && live && dead !== live);
  killed.child.kill("SIGKILL");
  await killed.done;
  for (let i = 0; i < 150 && podFor(killed.root); i++) await delay(200);
  assert.throws(() => execFileSync("podman", ["pod", "exists", dead]), { status: 1 });
  execFileSync("podman", ["pod", "exists", live]);
  sibling.go();
  killed.go();
  const resumed = launch(killed.root);
  runs.push(resumed);
  assert.deepEqual(await Promise.all([sibling.done, resumed.done]), [0, 0]);
});
