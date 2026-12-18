// Host services: a run that declares `services` off Linux starts them on the host (host-services.mjs).
// A fake container engine (a node script on disk) records every call and keeps its containers in a
// JSON file, so these tests execute the real start / reuse / refuse / check paths without Docker.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  containerName, ensureHostServices, findEngine, hasServices, runArgs, specHash, validateServices,
} from "../lib/host-services.mjs";

const CLI = path.resolve(import.meta.dirname, "../lib/cli.mjs");

// A port nothing listens on, so a test never depends on the machine's own services.
async function freePort() {
  const server = net.createServer().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const postgres = (port = 55462) => ({
  name: "postgres",
  image: "docker.io/pgvector/pgvector:pg17",
  env: { POSTGRES_USER: "secfix", POSTGRES_DB: "secfix_template", POSTGRES_PASSWORD_FILE: "/run/secrets/SCRATCH_PG" }, // allow-secret: a fake value for the fake engine
  secrets: { SCRATCH_PG: "TEST_SCRATCH_PG_PASSWORD" },
  args: ["postgres", "-p", String(port), "-c", "max_connections=400", "-c", "max_locks_per_transaction=1024"],
  listen: port,
  shmSize: "1g",
  ready: ["pg_isready", "-h", "127.0.0.1", "-p", String(port), "-U", "secfix", "-d", "secfix_template"],
  readyTimeoutSeconds: 5,
});

// An absolute interpreter path, so a test can give the fake a PATH that holds nothing else.
const ENGINE = `#!${process.execPath}
const fs = require("node:fs");
const stateFile = process.env.FAKE_ENGINE_STATE;
const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_ENGINE_LOG, JSON.stringify(args) + "\\n");
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state));
const [command] = args;
if (command === "info") process.exit(state.down ? 1 : 0);
if (command === "inspect") {
  const c = state.containers[args.at(-1)];
  if (!c) process.exit(1);
  console.log((c.running ? "true " : "false ") + c.spec);
  process.exit(0);
}
if (command === "run") {
  const name = args[args.indexOf("--name") + 1];
  const spec = args.find((a) => a.startsWith("pandastack.autobuild.host-service.spec=")).split("=")[1];
  if (state.raceOnRun) {
    // Another run created the container a moment earlier.
    state.containers[name] = { running: true, spec: state.raceOnRun === "same" ? spec : "another-spec" };
    save();
    console.error("the container name is already in use");
    process.exit(125);
  }
  if (state.failRun) { console.error("engine refused"); process.exit(125); }
  state.containers[name] = { running: !state.dieOnRun, spec };
  save();
  console.log("cid-" + name);
  process.exit(0);
}
if (command === "start") {
  if (state.failStart) { console.error("cannot start"); process.exit(125); }
  state.containers[args[1]].running = true;
  save();
  process.exit(0);
}
if (command === "exec") {
  const c = state.containers[args[1]];
  if (!c || !c.running) process.exit(1);
  if (args[2] === "df") { console.log("1B-blocks\\n" + (state.shm ?? 1073741824)); process.exit(0); }
  if (args[2] === "psql") { console.log(state.psql ?? "400\\n1024"); process.exit(0); }
  process.exit(state.neverReady ? 1 : 0);
}
process.exit(2);
`;

function fakeEngine(initial = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "ab-host-services-"));
  const bin = path.join(dir, "engine");
  writeFileSync(bin, ENGINE);
  chmodSync(bin, 0o755);
  const state = path.join(dir, "state.json");
  writeFileSync(state, JSON.stringify({ containers: {}, ...initial }));
  const log = path.join(dir, "calls.log");
  writeFileSync(log, "");
  const env = {
    PATH: process.env.PATH, HOME: dir, AUTOBUILD_CONTAINER_ENGINE: bin,
    FAKE_ENGINE_STATE: state, FAKE_ENGINE_LOG: log, TEST_SCRATCH_PG_PASSWORD: "local-only-value", // allow-secret: a fake value for the fake engine
  };
  return {
    dir, env,
    calls: () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)),
    state: () => JSON.parse(readFileSync(state, "utf8")),
  };
}

function capture() {
  const out = [];
  const err = [];
  return { out, err, log: (line) => out.push(line), error: (line) => err.push(line) };
}

test("hasServices is true only for a nonempty services array or a non-array value", () => {
  assert.equal(hasServices({}), false);
  assert.equal(hasServices({ services: [] }), false);
  assert.equal(hasServices({ services: [postgres()] }), true);
  assert.equal(hasServices({ services: "bad" }), true, "a malformed value still routes to validation, never silently to a plain run");
});

test("validateServices accepts the Linux sandbox's PostgreSQL service unchanged", () => {
  assert.doesNotThrow(() => validateServices([postgres()], { TEST_SCRATCH_PG_PASSWORD: "x" }));
});

test("validateServices rejects what the Linux supervisor rejects", () => {
  const env = { TEST_SCRATCH_PG_PASSWORD: "x" };
  const cases = [
    [[], /nonempty/],
    [[{ ...postgres(), extra: 1 }], /unknown service field: extra/],
    [[{ ...postgres(), name: "Bad Name" }], /invalid or duplicate service name/],
    [[postgres(), { ...postgres(), listen: 55463 }], /duplicate service name/],
    [[postgres(), { ...postgres(), name: "other" }], /duplicate port/],
    [[{ ...postgres(), image: "-rm" }], /invalid image/],
    [[{ ...postgres(), listen: 0 }], /invalid or duplicate port/],
    [[{ ...postgres(), listen: "55462" }], /invalid or duplicate port/],
    [[{ ...postgres(), shmSize: "1t" }], /invalid shmSize/],
    [[{ ...postgres(), args: "postgres" }], /args must be an argv array/],
    [[{ ...postgres(), ready: ["-h"] }], /invalid readiness command/],
    [[{ ...postgres(), ready: [] }], /invalid readiness command/],
    [[{ ...postgres(), readyTimeoutSeconds: 0 }], /invalid readyTimeoutSeconds/],
    [[{ ...postgres(), readyTimeoutSeconds: 3601 }], /invalid readyTimeoutSeconds/],
    [[{ ...postgres(), env: { "BAD-KEY": "x" } }], /invalid environment entry/],
    [[{ ...postgres(), env: { OK: 1 } }], /invalid environment entry/],
    [[{ ...postgres(), secrets: { "bad/name": "TEST_SCRATCH_PG_PASSWORD" } }], /invalid secret/],
  ];
  for (const [services, message] of cases) assert.throws(() => validateServices(services, env), message, JSON.stringify(services).slice(0, 80));
  assert.throws(() => validateServices([postgres()], {}), /needs the environment variable TEST_SCRATCH_PG_PASSWORD/);
});

test("runArgs publishes only on loopback, sizes /dev/shm, labels the spec and never carries a secret value", () => {
  const service = postgres();
  const args = runArgs(service, { SCRATCH_PG: "/state/autobuild-postgres-55462/SCRATCH_PG" });
  assert.deepEqual(args.slice(0, 4), ["run", "-d", "--name", "autobuild-postgres-55462"]);
  assert.equal(args[args.indexOf("--publish") + 1], "127.0.0.1:55462:55462");
  assert.equal(args[args.indexOf("--shm-size") + 1], "1g");
  assert.ok(args.includes(`pandastack.autobuild.host-service.spec=${specHash(service)}`));
  assert.ok(args.includes("/state/autobuild-postgres-55462/SCRATCH_PG:/run/secrets/SCRATCH_PG:ro"));
  assert.ok(args.includes("POSTGRES_PASSWORD_FILE=/run/secrets/SCRATCH_PG"));
  const image = args.indexOf(service.image);
  assert.deepEqual(args.slice(image + 1), service.args, "the service args follow the image");
  assert.ok(!args.join(" ").includes("local-only-value"));
});

test("specHash changes with the specification but not with a secret's value", () => {
  const a = postgres();
  assert.equal(specHash(a), specHash(postgres()));
  assert.notEqual(specHash(a), specHash({ ...postgres(), image: "docker.io/pgvector/pgvector:pg16" }));
  assert.notEqual(specHash(a), specHash({ ...postgres(), args: [...postgres().args, "-c", "fsync=off"] }));
  assert.notEqual(specHash(a), specHash({ ...postgres(), shmSize: "2g" }));
});

test("a fresh run starts the container, writes the secret 0600, waits for ready and checks PostgreSQL", async () => {
  const port = await freePort();
  const engine = fakeEngine();
  const io = capture();
  const code = ensureHostServices({ services: [postgres(port)] }, { env: engine.env, ...io });
  assert.equal(code, 0, io.err.join("\n"));
  const calls = engine.calls();
  assert.ok(calls.some((c) => c[0] === "run"), "the container was created");
  assert.ok(calls.some((c) => c[0] === "exec" && c[2] === "pg_isready"), "the readiness probe ran");
  assert.ok(calls.some((c) => c[0] === "exec" && c[2] === "psql"), "the settings were checked");
  const secret = path.join(engine.dir, `.local/state/pandastack/autobuild/host-services/autobuild-postgres-${port}/SCRATCH_PG`);
  assert.equal(readFileSync(secret, "utf8"), "local-only-value");
  assert.equal(statSync(secret).mode & 0o777, 0o600);
  assert.equal(statSync(path.dirname(secret)).mode & 0o777, 0o700);
  assert.ok(io.out.includes(`PASS PostgreSQL ${port} shm=1073741824 max_connections=400 max_locks_per_transaction=1024`), io.out.join("\n"));
  assert.ok(!calls.flat().join(" ").includes("local-only-value"), "the secret value never appears in an engine argument");
});

test("a running container from the same specification is reused, not recreated", () => {
  const engine = fakeEngine({ containers: { "autobuild-postgres-55462": { running: true, spec: specHash(postgres()) } } });
  const io = capture();
  assert.equal(ensureHostServices({ services: [postgres()] }, { env: engine.env, ...io }), 0, io.err.join("\n"));
  assert.ok(!engine.calls().some((c) => c[0] === "run" || c[0] === "start"));
  assert.ok(io.out.some((line) => line.includes("reusing autobuild-postgres-55462")));
});

test("a stopped container from the same specification is started again", () => {
  const engine = fakeEngine({ containers: { "autobuild-postgres-55462": { running: false, spec: specHash(postgres()) } } });
  const io = capture();
  assert.equal(ensureHostServices({ services: [postgres()] }, { env: engine.env, ...io }), 0, io.err.join("\n"));
  assert.ok(engine.calls().some((c) => c[0] === "start" && c[1] === "autobuild-postgres-55462"));
  assert.ok(!engine.calls().some((c) => c[0] === "run"));
});

test("a container with the same name from another specification is refused and left alone", () => {
  const engine = fakeEngine({ containers: { "autobuild-postgres-55462": { running: true, spec: "someoneelse" } } });
  const io = capture();
  assert.equal(ensureHostServices({ services: [postgres()] }, { env: engine.env, ...io }), 5);
  assert.match(io.err.join("\n"), /was not created from this service specification/);
  assert.ok(!engine.calls().some((c) => ["run", "start", "rm", "stop"].includes(c[0])), "nothing was replaced");
});

test("a PostgreSQL setting that differs from the configuration fails preflight", async () => {
  const port = await freePort();
  const engine = fakeEngine({ psql: "100\n64" });
  const io = capture();
  assert.equal(ensureHostServices({ services: [postgres(port)] }, { env: engine.env, ...io }), 5);
  assert.match(io.err.join("\n"), /setting mismatch: max_connections is 100, configured 400/);
});

test("a /dev/shm smaller than configured fails preflight", async () => {
  const port = await freePort();
  const engine = fakeEngine({ shm: 67108864 });
  const io = capture();
  assert.equal(ensureHostServices({ services: [postgres(port)] }, { env: engine.env, ...io }), 5);
  assert.match(io.err.join("\n"), /\/dev\/shm 67108864 is smaller than the configured 1g/);
});

test("no running engine fails preflight with a message that says what to start", () => {
  const engine = fakeEngine({ down: true });
  const io = capture();
  assert.equal(ensureHostServices({ services: [postgres()] }, { env: engine.env, ...io }), 5);
  assert.match(io.err.join("\n"), /neither is running/);
});

test("an invalid service fails preflight before the engine is touched", () => {
  const engine = fakeEngine();
  const io = capture();
  assert.equal(ensureHostServices({ services: [{ ...postgres(), listen: -1 }] }, { env: engine.env, ...io }), 5);
  assert.equal(engine.calls().length, 0);
});

test("a port already answered by something autobuild did not start is refused", async () => {
  const server = net.createServer().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const port = server.address().port;
  try {
    const engine = fakeEngine();
    const io = capture();
    const service = { ...postgres(), listen: port };
    assert.equal(ensureHostServices({ services: [service] }, { env: engine.env, ...io }), 5);
    assert.match(io.err.join("\n"), new RegExp(`port ${port} on 127.0.0.1 is already in use`));
    assert.ok(!engine.calls().some((c) => c[0] === "run"));
    assert.equal(containerName(service), `autobuild-postgres-${port}`);
  } finally {
    server.close();
  }
});

test("off Linux, `autobuild run` on a config with services goes to host services, not the sandbox refusal", { skip: process.platform === "linux" && "the Linux route is the sandbox" }, async () => {
  const port = await freePort();
  const engine = fakeEngine({ failRun: true });
  const project = mkdtempSync(path.join(tmpdir(), "ab-host-services-project-"));
  spawnSync("git", ["init", "-q", project]);
  writeFileSync(path.join(project, "autobuild.json"), JSON.stringify({ featuresFile: "features.json", progressFile: "PROGRESS.md", services: [postgres(port)] }));
  writeFileSync(path.join(project, "features.json"), JSON.stringify({ features: [] }));
  writeFileSync(path.join(project, "PROGRESS.md"), "");
  const result = spawnSync(process.execPath, [CLI, "run", "--backend", "claude"], { cwd: project, env: engine.env, encoding: "utf8", timeout: 60_000 });
  const output = result.stdout + result.stderr;
  assert.equal(result.status, 5, output);
  assert.doesNotMatch(output, /services require an array and Linux/);
  assert.match(output, new RegExp(`cannot start autobuild-postgres-${port}: engine refused`));
  assert.ok(existsSync(path.join(engine.dir, `.local/state/pandastack/autobuild/host-services/autobuild-postgres-${port}/SCRATCH_PG`)));
});

test("a service that never becomes ready fails preflight after its timeout", async () => {
  const port = await freePort();
  const engine = fakeEngine({ neverReady: true });
  const io = capture();
  const started = Date.now();
  assert.equal(ensureHostServices({ services: [{ ...postgres(port), readyTimeoutSeconds: 1 }] }, { env: engine.env, ...io }), 5);
  assert.match(io.err.join("\n"), /was not ready within 1s/);
  assert.ok(Date.now() - started >= 1000, "it waited for the configured timeout");
});

test("a service that exits before it is ready fails preflight and names the logs command", async () => {
  const port = await freePort();
  const engine = fakeEngine({ dieOnRun: true });
  const io = capture();
  assert.equal(ensureHostServices({ services: [postgres(port)] }, { env: engine.env, ...io }), 5);
  assert.match(io.err.join("\n"), new RegExp(`exited before it was ready \\(see: .+ logs autobuild-postgres-${port}\\)`));
});

test("a stopped container that cannot be started fails preflight", () => {
  const engine = fakeEngine({ failStart: true, containers: { "autobuild-postgres-55462": { running: false, spec: specHash(postgres()) } } });
  const io = capture();
  assert.equal(ensureHostServices({ services: [postgres()] }, { env: engine.env, ...io }), 5);
  assert.match(io.err.join("\n"), /cannot start autobuild-postgres-55462: cannot start/);
});

test("two runs starting at once: the one that loses the create reuses the other's container", async () => {
  const port = await freePort();
  const engine = fakeEngine({ raceOnRun: "same" });
  const io = capture();
  assert.equal(ensureHostServices({ services: [postgres(port)] }, { env: engine.env, ...io }), 0, io.err.join("\n"));
  assert.ok(io.out.some((line) => line.includes("started by another run at the same time")));
  assert.ok(engine.calls().some((c) => c[0] === "exec" && c[2] === "psql"), "the reused container is still checked");
});

test("a create that fails because a different container took the name is refused", async () => {
  const port = await freePort();
  const engine = fakeEngine({ raceOnRun: "other" });
  const io = capture();
  assert.equal(ensureHostServices({ services: [postgres(port)] }, { env: engine.env, ...io }), 5);
  assert.match(io.err.join("\n"), /cannot start autobuild-postgres-\d+: the container name is already in use/);
});

test("findEngine prefers podman, falls back to docker, and honors AUTOBUILD_CONTAINER_ENGINE", () => {
  const engine = fakeEngine();
  const only = (names) => {
    const dir = mkdtempSync(path.join(tmpdir(), "ab-engines-"));
    for (const name of names) {
      writeFileSync(path.join(dir, name), ENGINE);
      chmodSync(path.join(dir, name), 0o755);
    }
    return { ...engine.env, AUTOBUILD_CONTAINER_ENGINE: undefined, PATH: dir };
  };
  assert.equal(findEngine(only(["podman", "docker"])), "podman");
  assert.equal(findEngine(only(["docker"])), "docker");
  assert.equal(findEngine(only([])), null);
  assert.equal(findEngine({ ...only(["podman", "docker"]), AUTOBUILD_CONTAINER_ENGINE: engine.env.AUTOBUILD_CONTAINER_ENGINE }), engine.env.AUTOBUILD_CONTAINER_ENGINE);
});
