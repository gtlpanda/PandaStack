// Host services: the macOS (and any non-Linux) path for a run that declares `services`.
//
// On Linux a run with services goes to the rootless Podman sandbox (sandbox.mjs, supervisor.py), which
// needs Linux host facilities (/proc, cgroup delegation, sched_getaffinity). Elsewhere the loop runs on
// the host, so each declared service is started here instead: one container per service, published only
// on 127.0.0.1:<listen>, with the same readiness probe and PostgreSQL settings check the supervisor uses.
// The project's autobuild.json stays exactly as it is on Linux.
//
// A container is named after the service and its port, so independent clones of one project share it
// (their gate commands already serialize database work with flock). It is reused only when it was
// created from the same specification; anything else is refused, never replaced, because it may hold
// another project's data.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export const LABEL = "pandastack.autobuild.host-service";
const IMAGE = /^[a-zA-Z0-9][a-zA-Z0-9./_:@-]*$/;
const SIZE = /^[1-9][0-9]*[mg]$/;
const NAME = /^[a-z][a-z0-9-]*$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SECRET_NAME = /^[A-Za-z0-9_-]+$/;
const FIELDS = new Set(["name", "image", "env", "args", "listen", "shmSize", "ready", "readyTimeoutSeconds", "secrets"]);

export function hasServices(config) {
  return config.services !== undefined && !(Array.isArray(config.services) && config.services.length === 0);
}

// The same rules as supervisor.py validate(), so a config that runs in the Linux sandbox runs here.
export function validateServices(services, env = process.env) {
  if (!Array.isArray(services) || services.length === 0) throw new Error("services must be a nonempty array");
  const names = new Set();
  const ports = new Set();
  for (const s of services) {
    if (!s || typeof s !== "object" || Array.isArray(s)) throw new Error("each service must be an object");
    const unknown = Object.keys(s).filter((key) => !FIELDS.has(key));
    if (unknown.length) throw new Error(`unknown service field: ${unknown.join(", ")}`);
    if (typeof s.name !== "string" || !NAME.test(s.name) || names.has(s.name)) throw new Error(`invalid or duplicate service name: ${s.name}`);
    names.add(s.name);
    if (typeof s.image !== "string" || !IMAGE.test(s.image)) throw new Error(`service ${s.name}: invalid image`);
    if (!Number.isInteger(s.listen) || s.listen <= 0 || s.listen >= 65536 || ports.has(s.listen)) throw new Error(`service ${s.name}: invalid or duplicate port`);
    ports.add(s.listen);
    if (s.shmSize !== undefined && (typeof s.shmSize !== "string" || !SIZE.test(s.shmSize))) throw new Error(`service ${s.name}: invalid shmSize`);
    for (const [field, values] of [["args", s.args ?? []], ["ready", s.ready]]) {
      if (!Array.isArray(values) || !values.every((v) => typeof v === "string" && !v.includes("\0"))) throw new Error(`service ${s.name}: ${field} must be an argv array`);
    }
    if (!s.ready.length || s.ready[0].startsWith("-")) throw new Error(`service ${s.name}: invalid readiness command`);
    const timeout = s.readyTimeoutSeconds ?? 60;
    if (!Number.isInteger(timeout) || timeout <= 0 || timeout > 3600) throw new Error(`service ${s.name}: invalid readyTimeoutSeconds`);
    for (const [key, value] of Object.entries(s.env ?? {})) {
      if (!ENV_KEY.test(key) || typeof value !== "string") throw new Error(`service ${s.name}: invalid environment entry ${key}`);
    }
    for (const [name, key] of Object.entries(s.secrets ?? {})) {
      if (!SECRET_NAME.test(name) || typeof key !== "string") throw new Error(`service ${s.name}: invalid secret ${name}`);
      if (env[key] === undefined) throw new Error(`service ${s.name}: secret ${name} needs the environment variable ${key}`);
    }
  }
}

export function containerName(service) {
  return `autobuild-${service.name}-${service.listen}`;
}

// Identifies the specification a container was created from. Secret VALUES are left out (only their
// names and source variables count), so the label never carries a password.
export function specHash(service) {
  const spec = {
    image: service.image, env: service.env ?? {}, args: service.args ?? [], listen: service.listen,
    shmSize: service.shmSize ?? "64m", secrets: service.secrets ?? {},
  };
  return createHash("sha256").update(JSON.stringify(spec)).digest("hex").slice(0, 16);
}

export function runArgs(service, secretFiles) {
  const args = [
    "run", "-d", "--name", containerName(service),
    "--label", `${LABEL}=1`, "--label", `${LABEL}.spec=${specHash(service)}`,
    "--restart", "unless-stopped", "--pull", "missing",
    "--publish", `127.0.0.1:${service.listen}:${service.listen}`,
    "--shm-size", service.shmSize ?? "64m",
  ];
  for (const [key, value] of Object.entries(service.env ?? {})) args.push("--env", `${key}=${value}`);
  for (const [name, file] of Object.entries(secretFiles)) args.push("--volume", `${file}:/run/secrets/${name}:ro`);
  return [...args, service.image, ...(service.args ?? [])];
}

// Every engine call gets the caller's environment (DOCKER_HOST, CONTAINER_HOST and the like).
function run(engine, args, { env = process.env, timeout = 120_000 } = {}) {
  const result = spawnSync(engine, args, { encoding: "utf8", env, timeout });
  return { ok: result.status === 0, status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "", error: result.error };
}

export function findEngine(env = process.env) {
  const candidates = env.AUTOBUILD_CONTAINER_ENGINE ? [env.AUTOBUILD_CONTAINER_ENGINE] : ["podman", "docker"];
  for (const candidate of candidates) {
    if (run(candidate, ["info"], { env, timeout: 30_000 }).ok) return candidate;
  }
  return null;
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// true when something accepts a TCP connection on 127.0.0.1:port.
function portAnswers(port) {
  const probe = spawnSync(process.execPath, ["-e", `
    const s = require("node:net").connect({ host: "127.0.0.1", port: ${Number(port)} });
    s.setTimeout(1500);
    s.on("connect", () => { s.destroy(); process.exit(0); });
    s.on("timeout", () => process.exit(1));
    s.on("error", () => process.exit(1));`], { timeout: 5_000 });
  return probe.status === 0;
}

function inspect(engine, name, env) {
  const result = run(engine, ["inspect", "--format", `{{.State.Running}} {{index .Config.Labels "${LABEL}.spec"}}`, name], { env, timeout: 30_000 });
  if (!result.ok) return null;
  const [running, spec] = result.stdout.trim().split(/\s+/);
  return { running: running === "true", spec: spec ?? "" };
}

function writeSecrets(service, env, stateRoot) {
  const files = {};
  const secrets = Object.entries(service.secrets ?? {});
  if (!secrets.length) return files;
  const dir = path.join(stateRoot, containerName(service));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  for (const [name, key] of secrets) {
    const file = path.join(dir, name);
    writeFileSync(file, env[key], { mode: 0o600 });
    chmodSync(file, 0o600);
    files[name] = file;
  }
  return files;
}

function waitReady(engine, service, env) {
  const name = containerName(service);
  const end = Date.now() + (service.readyTimeoutSeconds ?? 60) * 1000;
  while (Date.now() < end) {
    if (run(engine, ["exec", name, ...service.ready], { env, timeout: 10_000 }).ok) return;
    const state = inspect(engine, name, env);
    if (!state?.running) throw new Error(`service ${service.name} exited before it was ready (see: ${engine} logs ${name})`);
    sleep(400);
  }
  throw new Error(`service ${service.name} was not ready within ${service.readyTimeoutSeconds ?? 60}s`);
}

// The supervisor's check_database: a PostgreSQL service must have the configured /dev/shm size and settings.
export function checkDatabase(engine, service, { env = process.env, log = console.log } = {}) {
  if (path.basename(service.ready[0]) !== "pg_isready") return;
  const name = containerName(service);
  const serviceEnv = service.env ?? {};
  const user = serviceEnv.POSTGRES_USER ?? "postgres";
  const database = serviceEnv.POSTGRES_DB ?? user;
  const size = service.shmSize ?? "64m";
  const expected = Number(size.slice(0, -1)) * (size.endsWith("g") ? 2 ** 30 : 2 ** 20);
  const df = run(engine, ["exec", name, "df", "-B1", "--output=size", "/dev/shm"], { env, timeout: 30_000 });
  const actual = Number(df.stdout.trim().split(/\s+/).at(-1));
  if (!df.ok || !Number.isFinite(actual)) throw new Error(`service ${service.name}: cannot read /dev/shm size`);
  if (actual < expected) throw new Error(`service ${service.name}: PostgreSQL /dev/shm ${actual} is smaller than the configured ${size}`);
  const settings = run(engine, ["exec", name, "psql", "-XqAt", "-U", user, "-d", database, "-p", String(service.listen),
    "-c", "SHOW max_connections; SHOW max_locks_per_transaction;"], { env, timeout: 30_000 });
  const values = settings.stdout.trim().split("\n");
  if (!settings.ok || values.length !== 2) throw new Error(`service ${service.name}: PostgreSQL settings unavailable`);
  const shown = { max_connections: values[0], max_locks_per_transaction: values[1] };
  for (const option of service.args ?? []) {
    for (const [key, value] of Object.entries(shown)) {
      if (option.startsWith(`${key}=`) && option.slice(key.length + 1) !== value) {
        throw new Error(`service ${service.name}: PostgreSQL setting mismatch: ${key} is ${value}, configured ${option.slice(key.length + 1)}`);
      }
    }
  }
  log(`PASS PostgreSQL ${service.listen} shm=${actual} max_connections=${values[0]} max_locks_per_transaction=${values[1]}`);
}

export function ensureService(engine, service, { env = process.env, stateRoot, log = console.log } = {}) {
  const name = containerName(service);
  const existing = inspect(engine, name, env);
  if (existing) {
    if (existing.spec !== specHash(service)) {
      throw new Error(`container ${name} exists but was not created from this service specification; remove it (${engine} rm -f ${name}) or free port ${service.listen}`);
    }
    if (!existing.running) {
      const started = run(engine, ["start", name], { env });
      if (!started.ok) throw new Error(`cannot start ${name}: ${started.stderr.trim() || started.status}`);
      log(`service ${service.name}: restarted ${name}`);
    } else {
      log(`service ${service.name}: reusing ${name} on 127.0.0.1:${service.listen}`);
    }
  } else {
    if (portAnswers(service.listen)) {
      throw new Error(`port ${service.listen} on 127.0.0.1 is already in use by something autobuild did not start; stop it so autobuild can start ${service.name}`);
    }
    const created = run(engine, runArgs(service, writeSecrets(service, env, stateRoot)), { env, timeout: 600_000 });
    if (created.ok) {
      log(`service ${service.name}: started ${name} on 127.0.0.1:${service.listen}`);
    } else {
      // Two runs starting at once: the other one created the container first. Use it if it is ours.
      const raced = inspect(engine, name, env);
      if (raced?.spec !== specHash(service)) throw new Error(`cannot start ${name}: ${created.stderr.trim() || created.status}`);
      log(`service ${service.name}: reusing ${name}, started by another run at the same time`);
    }
  }
  waitReady(engine, service, env);
  checkDatabase(engine, service, { env, log });
}

// Returns 0 when every service is ready, 5 (the preflight exit code) otherwise.
export function ensureHostServices(config, { env = process.env, log = console.log, error = console.error, stateRoot } = {}) {
  try {
    validateServices(config.services, env);
  } catch (problem) {
    error(`services: ${problem.message}`);
    return 5;
  }
  const engine = findEngine(env);
  if (!engine) {
    error("services: this run declares services; off Linux autobuild starts them with Podman or Docker, and neither is running (start Docker Desktop or `podman machine start`)");
    return 5;
  }
  const root = stateRoot ?? path.join(env.HOME ?? homedir(), ".local/state/pandastack/autobuild/host-services");
  for (const service of config.services) {
    try {
      ensureService(engine, service, { env, stateRoot: root, log });
    } catch (problem) {
      error(`services: ${problem.message}`);
      return 5;
    }
  }
  return 0;
}
