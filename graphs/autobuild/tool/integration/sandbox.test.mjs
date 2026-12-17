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
    claudeBin: "/project/tests/session", bughunt: false, sandbox: { diskGiB: 1 },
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

function launch(root, flags = [], backend = "claude", extra = {}) {
  const child = spawn(process.execPath, [CLI, "run", "--backend", backend, ...flags], {
    cwd: root, stdio: "inherit", env: { PATH: process.env.PATH, HOME: process.env.HOME,
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
      AB_TESTPW: "fixture", ...extra },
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

import { homedir } from "node:os";
import { unlinkSync } from "node:fs";
const list = () => JSON.parse(execFileSync(process.execPath, [CLI, "status", "--all", "--json"]));
async function until(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await delay(150);
  }
  assert.fail("condition timed out");
}
test("machine cap, queue, exact stop and stale records in an isolated VM", async t => {
  assert.deepEqual(list(), []);
  const cap = homedir() + "/.local/state/pandastack/autobuild/capacity.json";
  writeFileSync(cap, '{"maxLoops":1}', { flag: "wx" });
  const runs = [];
  t.after(() => {
    runs.forEach(r => r.child.kill());
    unlinkSync(cap);
  });
  const first = launch(fixture(1));
  runs.push(first);
  await ready(first);
  assert.equal(list().length, 1);
  assert.equal(list()[0].feature, "F-1");
  assert.equal(await launch(fixture(2), ["--no-wait"]).done, 17);
  const second = launch(fixture(3), ["--wait"]);
  runs.push(second);
  await until(() => list().length === 2);
  const third = launch(fixture(4));
  runs.push(third);
  await until(() => list().length === 3);
  const rows = list();
  assert.equal(rows.filter(r => r.status === "queued").length, 2);
  const id = rows.find(r => r.pid === third.child.pid).id;
  execFileSync(process.execPath, [CLI, "stop", id]);
  assert.equal(await third.done, 130);
  first.go();
  assert.equal(await first.done, 0);
  await ready(second);
  second.go();
  assert.equal(await second.done, 0);
  execFileSync("python3", ["-c", `
import sqlite3,pathlib,uuid
db=sqlite3.connect(pathlib.Path.home()/".local/state/pandastack/autobuild/runs.db")
with db:
    db.execute("insert into runs(id,root,supervisor,birth) values(?,?,1,'old-boot')",(uuid.uuid4().hex,'stale'))
`]);
  assert.deepEqual(list(), []);
  execFileSync("python3", ["-c", `
import sqlite3,pathlib
db=sqlite3.connect(pathlib.Path.home()/".local/state/pandastack/autobuild/runs.db")
assert db.execute("select count(*) from runs").fetchone()[0]==0
`]);
});

test("status lists three live sessions and stop targets only one running pod", async t => {
  const runs = [71, 72, 73].map(id => {
    const root = fixture(id);
    const file = root + "/autobuild.json";
    const config = JSON.parse(readFileSync(file));
    config.sandbox = { memory: "1g", diskGiB: 1 };
    writeFileSync(file, JSON.stringify(config));
    execFileSync("git", ["-C", root, "commit", "-qam", "smaller reservation"]);
    return launch(root);
  });
  t.after(() => runs.forEach(r => r.child.kill()));
  await Promise.all(runs.map(ready));
  const rows = list();
  assert.equal(rows.filter(r => r.status === "running" && r.feature === "F-1").length, 3);
  execFileSync(process.execPath, [CLI, "stop", rows.find(r => r.pid === runs[1].child.pid).id]);
  assert.equal(await runs[1].done, 130);
  assert.equal(list().length, 2);
  runs[0].go();
  runs[2].go();
  assert.deepEqual(await Promise.all([runs[0].done, runs[2].done]), [0, 0]);
});

test("nested hunt preflight, outbound HTTPS, private login and sanitized registry", async t => {
  const root = fixture(81);
  const file = root + "/autobuild.json";
  const config = JSON.parse(readFileSync(file));
  config.bughunt = true;
  // Stop in a simulated billing error after preflight, before any hunt session.
  config.preflight = [{ name: "verify boundary", command: [
    'test "$(cat "$HOME/.claude/.credentials.json")" = mock-private-login',
    'test ! -w "$HOME/.claude/.credentials.json"',
    'test "$ANTHROPIC_API_KEY" = mock-private-EXAMPLE',
    'test ! -e /run/podman/podman.sock',
    'curl -fsS --max-time 20 -o /dev/null https://registry.npmjs.org/',
  ].join(" && ") }];
  writeFileSync(file, JSON.stringify(config));
  writeFileSync(root + "/.harness-script.json", '[{"billing":true}]');
  execFileSync("git", ["-C", root, "commit", "-qam", "ordinary isolation preflight"]);
  const auth = root + "-login";
  execFileSync("mkdir", [auth]);
  writeFileSync(auth + "/.credentials.json", "mock-private-login");
  const run = launch(root, [], "claude", { CLAUDE_CONFIG_DIR: auth, ANTHROPIC_API_KEY: "mock-private-EXAMPLE" });
  t.after(() => run.child.kill());
  await ready(run);
  assert.doesNotMatch(JSON.stringify(list()), /mock-private/);
  assert.doesNotMatch(readFileSync(homedir() + "/.local/state/pandastack/autobuild/runs.db", "latin1"), /mock-private/);
  run.go();
  assert.equal(await run.done, 9);
  assert.equal(readFileSync(auth + "/.credentials.json", "utf8"), "mock-private-login");
});

test("the Cherry service initializes with the declared connection, lock and shared memory settings", async t => {
  const root = fixture(91);
  const file = root + "/autobuild.json";
  const config = JSON.parse(readFileSync(file));
  const example = JSON.parse(readFileSync(new URL("./cherry-crm.json", import.meta.url)));
  // Use the fixture runner and VM reservation, with the example service unchanged.
  config.services = example.services;
  config.preflight = [{ name: "Cherry settings", command: `test "$(PGPASSWORD=fixture psql -h 127.0.0.1 -p 55462 -U secfix -d secfix_template -XqAt -c "show max_connections; show max_locks_per_transaction;")" = "$(printf '400\\n1024')" ` }];
  config.gate = config.preflight;
  writeFileSync(file, JSON.stringify(config));
  const session = root + "/tests/session";
  writeFileSync(session, readFileSync(session, "utf8").replace("-U postgres -d postgres", "-U secfix -d secfix_template"));
  execFileSync("git", ["-C", root, "commit", "-qam", "Cherry configuration"]);
  const run = launch(root, [], "claude", { CHERRY_SCRATCH_PG_PASSWORD: "fixture" });
  t.after(() => run.child.kill());
  await ready(run);
  const id = list().find(row => row.pid === run.child.pid).id;
  const bytes = execFileSync("podman", ["exec", "ab-" + id + "-postgres", "df", "-B1", "--output=size", "/dev/shm"], { encoding: "utf8" }).trim().split("\n").at(-1);
  assert.equal(Number(bytes), 1024 ** 3);
  run.go();
  assert.equal(await run.done, 0);
});

test("next unrelated command reaps a pod abandoned by a dead supervisor", async t => {
  const run = launch(fixture(92));
  t.after(() => run.child.kill());
  await ready(run);
  const pod = execFileSync("python3", ["-c", `
import sqlite3,pathlib,sys,signal,os
db=sqlite3.connect(pathlib.Path.home()/".local/state/pandastack/autobuild/runs.db")
pid,pod,birth=db.execute("select supervisor,pod,birth from runs where root=?", (sys.argv[1],)).fetchone()
fd=os.pidfd_open(pid)
fields=pathlib.Path(f"/proc/{pid}/stat").read_text().rsplit(")",1)[1].split()
assert fields[1]==sys.argv[2] and birth.endswith(":"+fields[19])
signal.pidfd_send_signal(fd,signal.SIGKILL)
print(pod)
`, run.root, String(run.child.pid)], { encoding: "utf8" }).trim();
  await run.done;
  execFileSync("podman", ["pod", "exists", pod]);
  execFileSync(process.execPath, [CLI, "next"], { cwd: run.root });
  assert.throws(() => execFileSync("podman", ["pod", "exists", pod]), { status: 1 });
  assert.deepEqual(list(), []);
});

for (const kind of ["auth", "usage_limit"]) test("one account pauses both loops and only one session probes for " + kind, async t => {
  const runs = [41, 42].map(id => {
    const root = fixture(id);
    const file = root + "/autobuild.json";
    const config = JSON.parse(readFileSync(file));
    config.limits.probeEveryMinutes = 0.06;
    config.claudeBin = "/missing/use-launch-override";
    writeFileSync(file, JSON.stringify(config));
    const script = root + "/tests/session";
    writeFileSync(script, readFileSync(script, "utf8").replace("set -eu", `set -eu
if [[ " $* " == *" --tools "* ]]; then
  echo "$*" >>logs/probes
  echo '{"type":"result","subtype":"success","is_error":false,"result":"OK"}'
  exit 0
fi
test "$AUTOBUILD_SUBAGENT_MODEL" = fixture-worker
node -e 'require("node:assert/strict").equal(require("./.harness/session-settings.json").env.CLAUDE_CODE_SUBAGENT_MODEL, "fixture-worker")'
[[ " $* " != *" --max-budget-usd "* ]]
if ! test -f logs/auth; then
  touch logs/auth
  until test -f logs/release; do sleep .1; done
  echo '{"type":"result","subtype":"success","is_error":true,"result":"${kind === "auth" ? "Failed to authenticate" : "Usage limit reached"}"}'
  exit 1
fi`));
    execFileSync("git", ["-C", root, "commit", "-qam", "simulated login"]);
    return launch(root, [], "claude", {
      AUTOBUILD_CLAUDE_BIN: "/project/tests/session", AUTOBUILD_PROBE_MODEL: "fixture-probe",
      AUTOBUILD_SUBAGENT_MODEL: "fixture-worker", AUTOBUILD_BILLING: "subscription",
    });
  });
  t.after(() => runs.forEach(r => r.child.kill()));
  await until(() => runs.every(r => existsSync(r.root + "/logs/auth")));
  runs.forEach(r => writeFileSync(r.root + "/logs/release", ""));
  await until(() => list().filter(r => r.waiting === kind).length === 2);
  await Promise.all(runs.map(ready));
  const probes = runs.flatMap(r => existsSync(r.root + "/logs/probes") ? readFileSync(r.root + "/logs/probes", "utf8").trim().split("\n") : []);
  assert.equal(probes.length, 1);
  assert.match(probes[0], /--model fixture-probe /);
  runs.forEach(r => r.go());
  assert.deepEqual(await Promise.all(runs.map(r => r.done)), [0, 0]);
});

test("Claude and Codex clones report shared and frozen paths without changing delivery", async t => {
  const left = fixture(53), right = left + "-codex";
  const git = (root, ...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
  git(left, "clone", "--no-local", "-q", left, right);
  git(right, "config", "user.name", "Test");
  git(right, "config", "user.email", "test@example.com");
  git(right, "checkout", "-qb", "codex-side");
  writeFileSync(right + "/.harness-script.json", '[{"build":"F-1"}]');
  const config = JSON.parse(readFileSync(right + "/autobuild.json"));
  Object.assign(config, { branch: "codex-side", codexBin: "/missing/use-launch-override", deliveryMode: "pr-first", commitGate: config.gate });
  writeFileSync(right + "/autobuild.json", JSON.stringify(config));
  const session = right + "/tests/session";
  writeFileSync(session, readFileSync(session, "utf8").replace("fake-claude.mjs", "fake-codex.mjs"));
  for (const root of [left, right]) {
    writeFileSync(root + "/shared.txt", root);
    writeFileSync(root + "/tests/F-1.test", "frozen " + root);
    git(root, "add", "-A");
    git(root, "commit", "-qm", "independent changes");
  }
  const runs = [launch(left), launch(right, [], "codex", { AUTOBUILD_CODEX_BIN: "/project/tests/session" })];
  t.after(() => runs.forEach(r => r.child.kill()));
  await Promise.all(runs.map(ready));
  await until(() => list().filter(r => r.overlaps?.some(w => w.file === "tests/F-1.test" && w.protectedPath)
    && r.overlaps.some(w => w.file === "shared.txt" && !w.protectedPath)).length === 2);
  const status = execFileSync(process.execPath, [CLI, "status", "--all"], { encoding: "utf8" });
  assert.match(status, /FROZEN "tests\/F-1.test"/);
  assert.match(status, /SHARED "shared.txt"/);
  runs.forEach(r => r.go());
  assert.deepEqual(await Promise.all(runs.map(r => r.done)), [0, 0]);
  for (const root of [left, right]) {
    assert.match(readFileSync(root + "/PROGRESS.md", "utf8"), /Merge overlap.*frozen.*F-1.test/);
    assert.equal(git(root, "status", "--porcelain"), "");
  }
  assert.equal(JSON.parse(readFileSync(right + "/.harness/delivery-status.json")).mergeReady, false);
});

test("resolved Claude session and total spending caps survive sandbox launch", async t => {
  const root = fixture(93);
  const script = root + "/tests/session";
  writeFileSync(script, readFileSync(script, "utf8").replace("set -eu", `set -eu
[[ " $* " == *" --max-budget-usd 2 "* ]] || exit 91`));
  execFileSync("git", ["-C", root, "commit", "-qam", "assert session cap"]);
  const run = launch(root, [], "claude", { AUTOBUILD_TOTAL_BUDGET_USD: "0.01", AUTOBUILD_MAX_BUDGET_USD: "2" });
  t.after(() => run.child.kill());
  await ready(run);
  run.go();
  assert.equal(await run.done, 6);
});

test("disk admission refuses oversized reservations before creating a pod", async () => {
  const root = fixture(101);
  const file = root + "/autobuild.json";
  const config = JSON.parse(readFileSync(file));
  config.sandbox = { diskGiB: 9999999 };
  writeFileSync(file, JSON.stringify(config));
  const run = launch(root, ["--no-wait"]);
  assert.equal(await run.done, 5);
  assert.deepEqual(list(), []);
});

test("doctor checks two clones, real browser and database with a simulated saved login", { timeout: 155000 }, async () => {
  const roots = [102, 103].map(id => {
    const root = fixture(id);
    const file = root + "/autobuild.json";
    const config = JSON.parse(readFileSync(file));
    config.sandbox = { runnerImage: "localhost/autobuild-browser:1", diskGiB: 1, checks: {
      browser: ["node", "/opt/tools/browser-smoke.cjs"],
      dependencies: ["test", "-f", "/project/tests/F-1.test"],
    }};
    config.bughunt = true;
    writeFileSync(file, JSON.stringify(config));
    writeFileSync(root + "/tests/session", '#!/bin/sh\ntest "$*" = "auth status" && test -r "$HOME/.claude/.credentials.json"\n');
    execFileSync("git", ["-C", root, "commit", "-qam", "probe project"]);
    return root;
  });
  const login = roots[0] + "-login";
  execFileSync("mkdir", [login]);
  writeFileSync(login + "/.credentials.json", "doctor-fixture");
  const output = execFileSync(process.execPath, [CLI, "doctor", "--backend", "claude", "--peer", roots[1]], {
    cwd: roots[0], env: { HOME: homedir(), PATH: process.env.PATH, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
      DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS, CLAUDE_CONFIG_DIR: login, AB_TESTPW: "fixture" },
    encoding: "utf8", timeout: 150000,
  });
  assert.doesNotMatch(output, /FAIL|doctor-fixture/);
  for (const name of ["browser", "dependencies", "loopback 55462", "wall/monotonic", "saved login", "one simulated account probe", "flock"]) {
    assert.equal(output.split(name).length, 3, output);
  }
  for (const root of roots) assert.equal(existsSync(root + "/.harness-script.json.calls"), false);
  assert.deepEqual(list(), []);
});
