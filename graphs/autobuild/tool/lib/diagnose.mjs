// Run inside two read-only runners using disposable services. Never launch
// a builder, install project dependencies or issue a paid model request.
import { spawnSync, spawn } from "node:child_process";
import { connect, createServer } from "node:net";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync, writeFileSync, existsSync, accessSync, constants } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { request } from "./channel.mjs";
import { sharedWait } from "./budget.mjs";
import { git, buildEnv } from "./proc.mjs";
import { providerDetails } from '../../../../core/skills/native-runtime/launch-settings.mjs'

async function barrier(stage) {
  const start = performance.now();
  while (performance.now() - start < 30000) {
    const result = await request({ barrier: stage });
    if (result.peers === 2) return result;
    await sleep(200);
  }
  throw Error("peer unavailable");
}

async function clockStable() {
  const wall = Date.now(), start = performance.now();
  let jump = 0;
  while (performance.now() - start < 65000) {
    await sleep(500);
    jump = Math.max(jump, Math.abs(Date.now() - wall - (performance.now() - start)));
  }
  return jump < 250;
}

export async function diagnose(config) {
  let failed = false;
  const report = (ok, label) => {
    if (!ok) failed = true;
    console.log(ok ? "PASS" : "FAIL", config.branch || config.backend, label);
  };
  const env = buildEnv(config);
  const command = ([bin, ...args]) => spawnSync(bin, args, {
    env, stdio: "ignore", timeout: 30000, killSignal: "SIGKILL",
  }).status === 0;
  const clock = clockStable();
  const marker = randomUUID();
  const server = createServer(s => s.end());
  const ports = new Set(config.services.map(s => s.listen));
  let port = 38541;
  while (ports.has(port)) port++;
  let lock;
  try {
    server.listen(port, "127.0.0.1");
    await once(server, "listening");
    writeFileSync("/tmp/autobuild-doctor", marker, { flag: "wx" });
    lock = spawn("flock", ["-n", "/tmp/autobuild-doctor.lock", "sh", "-c", "echo held; cat >/dev/null"]);
    lock.on("error", () => {});
    if (!await Promise.race([once(lock.stdout, "data").then(() => true), once(lock, "exit").then(() => false)]))
      throw Error("lock");
    await barrier(1);
    const waited = await sharedWait(request, {}, async () => ({ code: 0, result: { subtype: "success" } }), 1);
    const paired = await barrier(2);
    report(waited.retry && paired.probes === 1, "one simulated account probe for both loops");
    report(readFileSync("/tmp/autobuild-doctor", "utf8") === marker && lock.exitCode === null,
      "simultaneous fixed server port, private /tmp and flock");
  } catch {
    report(false, "paired server, /tmp, flock and shared probe (check peer capacity)");
  } finally {
    lock?.stdin.end();
    server.close();
  }
  for (const service of config.services) {
    const socket = connect(service.listen, "127.0.0.1");
    socket.setTimeout(3000, () => socket.destroy(Error("timeout")));
    try {
      await once(socket, "connect");
      report(true, service.name + " loopback " + service.listen);
    } catch { report(false, service.name + " loopback " + service.listen); }
    finally { socket.destroy(); }
  }
  const setting = key => git(config, ["config", "--get", key]).output.trim();
  report(setting("gc.auto") === "0" && setting("maintenance.auto") === "false" &&
    (!config.branch || git(config, ["branch", "--show-current"]).output.trim() === config.branch),
  "Git branch, disabled auto GC and maintenance");
  for (const name of ["dependencies", "browser"]) {
    const argv = config.sandbox?.checks?.[name];
    report(argv && command(argv), argv ? name : "missing sandbox.checks." + name);
  }
  const login = "/run/autobuild-login";
  let readOnly = false;
  if (existsSync(login)) {
    try { accessSync(login, constants.W_OK); } catch { readOnly = true; }
  }
  const provider = providerDetails(config.backend, 'codex')
  const auth = [config[provider.binKey], ...provider.loginStatusArgs]
  report(readOnly && command(auth), "read-only saved login and provider CLI status");
  report(command(["curl", "-fsS", "--max-time", "10", "-o", "/dev/null", "https://registry.npmjs.org/"]), "outbound HTTPS");
  const stable = await clock;
  report(stable, stable ? "65 s wall/monotonic clock comparison" : "wall clock jumped, stabilize the host and rerun before diagnosing test failures");
  return failed ? 5 : 0;
}
