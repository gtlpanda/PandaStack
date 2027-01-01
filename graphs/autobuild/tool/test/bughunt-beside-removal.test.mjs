// The final hunt beside another session's removal of a hunt checkout, and beside a stop request that arrives before its session: it never
// waits, no session starts that nobody ends, and the hunt's lock is not left behind.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { HUNT_EXIT } from "../lib/bughunt.mjs";
import { CLI, loopEnv, project } from "../test-fixtures/project.mjs";

const git = (root, ...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();

/** Every feature passes already, so the loop goes straight to its final hunt. */
function readyForTheHunt(t) {
  const root = project(["F-1"]);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, "branch", "main");
  const edit = (name, change) => {
    const file = path.join(root, name), data = JSON.parse(readFileSync(file, "utf8"));
    change(data);
    writeFileSync(file, JSON.stringify(data, null, 2));
  };
  edit("autobuild.json", (config) => { config.bughuntBase = "main"; });
  edit("features.json", (doc) => { doc.features[0].passes = true; });
  writeFileSync(path.join(root, "F-1.done"), "");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "every feature passes");
  return root;
}

/** Runs the loop with a hunt session that only says that it started. */
function run(t, root, extra = {}) {
  const session = path.join(root, ".harness", "session.sh"), started = path.join(root, ".harness", "session-started");
  mkdirSync(path.dirname(session), { recursive: true });
  writeFileSync(session, `#!/bin/bash\ntouch "${started}"\n`);
  chmodSync(session, 0o755);
  const env = { ...loopEnv(path.join(root, ".harness-script.json")), AUTOBUILD_BUGHUNT: "1", AUTOBUILD_BACKEND: "claude", AUTOBUILD_CLAUDE_BIN: session, ...extra };
  const loop = spawn(process.execPath, [CLI, "run"], { cwd: root, env, stdio: "ignore", timeout: 50_000, killSignal: "SIGKILL" });
  t.after(() => loop.kill("SIGKILL"));
  const logs = path.join(root, "logs"), files = () => (existsSync(logs) ? readdirSync(logs) : []);
  return {
    loop,
    ended: new Promise((resolve) => loop.on("close", (code, signal) => resolve(code ?? signal))),
    log: () => files().filter((name) => name.startsWith("loop-")).map((name) => readFileSync(path.join(logs, name), "utf8")).join("\n"),
    // The launcher opens this log before it starts the session, so it also shows one that was ended at once.
    sessionBegan: () => existsSync(started) || files().some((name) => name.endsWith("-bughunt.jsonl")),
    locked: () => existsSync(path.join(root, ".git", "native-hunt.lock")),
  };
}

/** A removal at work of the checkout of `key`, by a process that is alive: this one. */
function removalOf(root, key) {
  const removals = path.join(root, ".git", "hunt-cleanup"), file = path.join(removals, `${process.pid}-${key}-${randomUUID()}`);
  mkdirSync(removals, { recursive: true });
  writeFileSync(file, "");
  return file;
}

test("a hunt whose checkout is being removed is refused at once: no session and no lock", async (t) => {
  const root = readyForTheHunt(t), intake = fileURLToPath(new URL("../../../hunt/skills/bughunt/intake.mjs", import.meta.url));
  const branch = git(root, "rev-parse", "--abbrev-ref", "HEAD");
  const out = execFileSync(process.execPath, [intake, root, "--branch", branch, "--base", "main"], { encoding: "utf8" });
  const removal = removalOf(root, path.basename(path.dirname(out.split("\n")[0])));
  const { ended, log, sessionBegan, locked } = run(t, root);
  assert.equal(await ended, HUNT_EXIT, log());
  assert.match(log(), /could not start \(intake: INTAKE: FAIL the checkout of an earlier hunt of this branch is being removed/);
  assert.deepEqual([sessionBegan(), locked(), existsSync(removal)], [false, false, true], log());
});

test("the removal of another branch's checkout neither stops the hunt nor makes it wait", async (t) => {
  const root = readyForTheHunt(t), removal = removalOf(root, "another-hunt");
  const { ended, log, sessionBegan } = run(t, root);
  await ended;
  assert.deepEqual([sessionBegan(), existsSync(removal), /is being removed/.test(log())], [true, true, false], log());
});

test("a stop that comes while the hunt is prepared starts no session, exits 130 and leaves no lock", async (t) => {
  const root = readyForTheHunt(t), inside = path.join(root, ".git", "inside");
  // A git that pauses when the intake makes the checkout: the loop is blocked until the intake ends.
  const bin = path.join(root, ".git", "bin"), real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  mkdirSync(bin);
  writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase " $* " in *" worktree add "*) touch "${inside}"; sleep 2 ;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
  const { loop, ended, log, sessionBegan, locked } = run(t, root, { PATH: bin + path.delimiter + process.env.PATH });
  while (!existsSync(inside) && loop.exitCode === null && loop.signalCode === null) await new Promise((resolve) => setTimeout(resolve, 10));
  loop.kill("SIGTERM");
  const code = await ended;
  assert.ok(existsSync(inside), log());
  assert.match(log(), /interrupted; stopping the running session/);
  assert.deepEqual([code, sessionBegan(), locked()], [130, false, false], log());
  const hunts = path.join(root, ".git", "bughunt"), [key] = readdirSync(hunts);
  assert.deepEqual(readdirSync(path.join(hunts, key, "open-hunts")), [], "the hunt that did not start holds its checkout back");
});
