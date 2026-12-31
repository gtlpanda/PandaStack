// A stop request that arrives during a session, a gate, a feature's tests or a hunt must be honoured: exit 130, nothing
// accepted that was not checked, nothing hidden that was found, no lock left, and a next run that starts and goes on.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { CLI, KIT, homeOf, leaveRunRegistry, loopEnv, project } from "../test-fixtures/project.mjs";

const CODEX = { AUTOBUILD_BACKEND: "codex", AUTOBUILD_CODEX_BIN: path.join(KIT, "test-fixtures", "fake-codex.mjs"), AUTOBUILD_CLAUDE_BIN: "/no/claude" };
const HUNT = { ...CODEX, AUTOBUILD_BUGHUNT: "1" };
const git = (root, ...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
const subjects = (root) => git(root, "log", "--format=%s");
const passes = (root) => JSON.parse(readFileSync(path.join(root, "features.json"), "utf8")).features[0].passes === true;
const state = (root, name) => path.join(root, ".harness", name);
const feedback = (root) => ["gate-feedback.json", "codex-feedback.txt"].map((name) => state(root, name)).filter(existsSync).map((file) => readFileSync(file, "utf8")).join("\n");

function configure(root, patch) {
  const file = path.join(root, "autobuild.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), gateCache: false, ...patch }, null, 2));
  git(root, "commit", "-qam", "config");
}

function passEveryFeature(root) {
  const doc = JSON.parse(readFileSync(path.join(root, "features.json"), "utf8"));
  for (const feature of doc.features) { feature.passes = true; writeFileSync(path.join(root, `${feature.id}.done`), ""); }
  writeFileSync(path.join(root, "features.json"), JSON.stringify(doc, null, 2));
  git(root, "add", "-A");
  git(root, "commit", "-qm", "every feature passes");
}

/** Runs the loop as a terminal does, in a process group of its own; returns its exit code and this run's log lines. */
async function runLoop(root, script, env = {}, whileRunning = async () => {}) {
  const scriptFile = path.join(root, ".harness-script.json"), logs = path.join(root, "logs");
  // Two runs that start in the same second write to one log file, so only what this run adds counts.
  const loopLogs = () => (existsSync(logs) ? readdirSync(logs) : []).filter((name) => name.startsWith("loop-")).map((name) => [name, readFileSync(path.join(logs, name), "utf8")]);
  const earlier = new Map(loopLogs());
  writeFileSync(scriptFile, JSON.stringify(script));
  const loop = spawn(process.execPath, [CLI, "run"], { cwd: root, env: { ...loopEnv(scriptFile), ...env }, stdio: "ignore", detached: true, timeout: 100_000, killSignal: "SIGKILL" });
  const ended = new Promise((resolve) => loop.on("close", (code, signal) => resolve(code ?? signal)));
  await whileRunning(loop);
  const code = await ended;
  return { code, log: loopLogs().map(([name, text]) => text.slice(earlier.get(name)?.length ?? 0)).join("\n") };
}

/** The stopped run left no lock, and the next one runs to its end: `code`, by default 0 with every feature built and gated. */
async function nextRunGoesOn(root, script = [{ build: "F-1" }], env = {}, code = 0) {
  assert.equal(existsSync(state(root, "loop.pid")), false, "loop.pid is left");
  assert.equal(existsSync(path.join(root, ".git/native-hunt.lock")), false, "the hunt's lock is left");
  const next = await runLoop(root, script, env);
  assert.equal(next.code, code, next.log);
  assert.doesNotMatch(next.log, /another autobuild loop|Another native hunt/);
}

// Who gets the stop: the loop alone (`kill`), or the loop and the step it runs (Ctrl-C in a terminal). Test runners answer
// Ctrl-C with a plain exit 1, so the step does too. The stop comes once, while the file `armed` is there.
const STOPS = [
  { how: "SIGTERM to the loop", signal: (pid) => `kill -TERM ${pid}` },
  // The loop looks for that request 4 times a second.
  { how: "autobuild stop, with a run registry", signal: () => `"${process.execPath}" "${CLI}" stop $(ls "$HOME/.local/state/pandastack/autobuild/host" | grep -xE '[a-f0-9]{32}'); sleep 0.5`, registry: true },
  { how: "Ctrl-C to the group", signal: (pid) => `trap 'exit 1' INT; kill -INT -- -${pid}; sleep 5`, ctrlC: true },
];
for (const { how, signal, registry, ctrlC = false } of STOPS) {
  const stopTest = (name, body) => test(`a stop during ${name} (${how})`, async (t) => {
    const root = project(["F-1"]);
    t.after(() => rmSync(root, { recursive: true, force: true }));
    git(root, "branch", "main");
    if (registry) leaveRunRegistry(root);
    homeOf(root);
    writeFileSync(state(root, "armed"), "");
    await body(root);
  });
  const stopOnce = (root, when = "true", then = "") => `if [ -e "${state(root, "armed")}" ] && ${when}; then rm "${state(root, "armed")}"; ${signal(`$(cat "${state(root, "loop.pid")}")`)}; ${then}fi`;
  const step = (root, when, then) => [{ name: "stop the loop", command: stopOnce(root, when, then) }];
  const FAILS = "echo REAL-FAILURE; exit 1; ";

  stopTest("the preflight builds nothing", async (root) => {
    configure(root, { preflight: step(root) });
    const { code, log } = await runLoop(root, [{ build: "F-1" }]);
    assert.equal(code, 130, log);
    assert.doesNotMatch(log, /iteration 1/);
    await nextRunGoesOn(root);
  });

  stopTest("a feature's host gate", async (root) => {
    configure(root, { claudeGate: "host", gate: step(root) });
    const { code, log } = await runLoop(root, [{ build: "F-1" }]);
    assert.equal(code, 130, log);
    assert.match(log, /running the gate host-side/);
    assert.doesNotMatch(log, /F-1 PASSED|Done\./);
    // A gate that Ctrl-C cut off judged nothing: the feature is neither passed nor failed.
    assert.equal(passes(root), !ctrlC);
    assert.match(subjects(root), ctrlC ? /^chore\(autobuild\): F-1 was not gated, the run was stopped; passes reverted\n/ : /^feat\(F-1\): built\n/);
    assert.doesNotMatch(subjects(root), /fails the gate/);
    assert.equal(feedback(root), "");
    await nextRunGoesOn(root);
  });

  stopTest("a feature's host gate that fails", async (root) => {
    configure(root, { claudeGate: "host", gate: step(root, "true", FAILS) });
    const { code, log } = await runLoop(root, [{ build: "F-1" }]);
    assert.equal(code, 130, log);
    assert.equal(passes(root), false);
    assert.match(subjects(root), ctrlC ? /F-1 was not gated/ : /F-1 fails the gate after the session; passes reverted/);
    if (ctrlC) assert.equal(feedback(root), ""); else assert.match(feedback(root), /REAL-FAILURE/);
    assert.equal(git(root, "status", "--porcelain"), "");
    await nextRunGoesOn(root);
  });

  stopTest("the Codex host gate commits nothing", async (root) => {
    configure(root, { gate: step(root) });
    const { code, log } = await runLoop(root, [{ build: "F-1" }], CODEX);
    assert.equal(code, 130, log);
    assert.doesNotMatch(subjects(root), /feat\(F-1\)/);
    assert.equal(passes(root), false);
    assert.equal(feedback(root), "");
    assert.ok(existsSync(path.join(root, "F-1.done")), "the work is kept");
    await nextRunGoesOn(root, undefined, CODEX);
  });

  stopTest("the Codex host gate that fails", async (root) => {
    configure(root, { gate: step(root, "true", FAILS) });
    writeFileSync(state(root, "codex-feedback.txt"), "of an earlier attempt");
    const { code, log } = await runLoop(root, [{ build: "F-1" }], CODEX);
    assert.equal(code, 130, log);
    assert.match(feedback(root), ctrlC ? /^of an earlier attempt$/ : /^stop the loop: [\s\S]*REAL-FAILURE/);
    await nextRunGoesOn(root, undefined, CODEX);
  });

  for (const fails of [false, true]) stopTest(`a feature's own ${fails ? "failing " : ""}tests starts no gate and leaves it unpassed`, async (root) => {
    // The session runs these tests too; the loop runs them once the feature is committed.
    writeFileSync(path.join(root, "runner.sh"), stopOnce(root, "git log -1 --format=%s | grep -q '^feat(F-1)'", fails ? FAILS : ""));
    git(root, "add", "runner.sh");
    configure(root, { claudeGate: "host", runners: { unit: { group: "unit", command: `bash "${root}/runner.sh"` } }, gate: [{ name: "later gate", command: `touch "${state(root, "gate-ran")}"` }] });
    const { code, log } = await runLoop(root, [{ build: "F-1" }]);
    assert.equal(code, 130, log);
    assert.equal(existsSync(state(root, "gate-ran")), false);
    assert.equal(passes(root), false);
    assert.match(subjects(root), fails && !ctrlC ? /F-1 test fails after the session; passes reverted/ : /F-1 was not gated/);
    assert.equal(git(root, "status", "--porcelain"), "");
    await nextRunGoesOn(root);
  });

  stopTest("the own tests of a feature that the host gated keeps it passed", async (root) => {
    writeFileSync(path.join(root, "runner.sh"), stopOnce(root, "git log -1 --format=%s | grep -q '^feat(F-1)'"));
    git(root, "add", "runner.sh");
    configure(root, { runners: { unit: { group: "unit", command: `bash "${root}/runner.sh"` } } });
    const { code, log } = await runLoop(root, [{ build: "F-1" }], CODEX);
    assert.equal(code, 130, log);
    assert.equal(passes(root), true);
    assert.match(subjects(root), /^feat\(F-1\)/);
    await nextRunGoesOn(root, [], CODEX);
  });

  const reviewing = { limits: { maxIterations: 5, noProgressLimit: 2, reviewEvery: 1 } };
  const afterFeature = "git log --format=%s | grep -q '^feat(F-1)'";
  stopTest("the Codex review gate commits no review", async (root) => {
    configure(root, { ...reviewing, gate: step(root, afterFeature) });
    const { code, log } = await runLoop(root, [{ build: "F-1" }, { review: true }], CODEX);
    assert.equal(code, 130, log);
    assert.match(log, /review: comparing/);
    assert.doesNotMatch(subjects(root), /chore\(review\)/);
    assert.equal(feedback(root), "");
    await nextRunGoesOn(root, [{ review: true }], CODEX);
    assert.match(subjects(root), /chore\(review\)/);
  });

  stopTest("the PR handoff checks hands nothing over", async (root) => {
    configure(root, { deliveryMode: "pr-first", gate: [{ name: "deferred", command: "exit 71" }], commitGate: step(root) });
    passEveryFeature(root);
    const { code, log } = await runLoop(root, []);
    assert.equal(code, 130, log);
    assert.doesNotMatch(log, /PR handoff checks failed/);
    assert.equal(existsSync(state(root, "delivery-status.json")), false);
    await nextRunGoesOn(root, []);
    assert.equal(existsSync(state(root, "delivery-status.json")), true);
  });

  stopTest("the final full gate is never Done", async (root) => {
    configure(root, { gate: step(root) });
    passEveryFeature(root);
    const { code, log } = await runLoop(root, []);
    assert.equal(code, 130, log);
    assert.doesNotMatch(log, /Done\.|final full gate failed/);
    await nextRunGoesOn(root, []);
  });

  stopTest("the hunt's host gate records no hunt and gives its lock back", async (root) => {
    configure(root, { bughuntBase: "main", gate: step(root) });
    passEveryFeature(root);
    const { code, log } = await runLoop(root, [], HUNT);
    assert.equal(code, 130, log);
    assert.match(log, /bug hunt: \/bughunt --fix over autobuild/);
    assert.doesNotMatch(log, /host gate: FAIL/);
    assert.doesNotMatch(subjects(root), /chore\(bughunt\)/);
    assert.equal(existsSync(state(root, "bughunt.json")), false);
    await nextRunGoesOn(root, [], HUNT);

    // The next run finds that hunt and only gates again: a stop there is the same.
    writeFileSync(state(root, "armed"), "");
    const cached = await runLoop(root, [], HUNT);
    assert.equal(cached.code, 130, cached.log);
    assert.doesNotMatch(cached.log, /\/bughunt --fix over|host gate: FAIL/);
    await nextRunGoesOn(root, [], HUNT);
  });

  for (const backend of ["claude", "codex"]) stopTest(`a ${backend} hunt session ends the session and gives the hunt's lock back`, async (root) => {
    configure(root, { bughuntBase: "main" });
    passEveryFeature(root);
    const session = state(root, "session.sh"), pidFile = state(root, "session.pid");
    writeFileSync(session, `#!/bin/bash\necho $$ > "${pidFile}.new"; mv "${pidFile}.new" "${pidFile}"\nexec sleep 300\n`);
    chmodSync(session, 0o755);
    const env = { AUTOBUILD_BUGHUNT: "1", AUTOBUILD_BACKEND: backend, AUTOBUILD_CLAUDE_BIN: "/no/claude", [`AUTOBUILD_${backend.toUpperCase()}_BIN`]: session };
    const { code, log } = await runLoop(root, [], env, async (loop) => {
      while (!existsSync(pidFile) && loop.exitCode === null && loop.signalCode === null) await new Promise((resolve) => setTimeout(resolve, 20));
      if (ctrlC) process.kill(-loop.pid, "SIGINT"); else execFileSync("bash", ["-c", signal(loop.pid)], { env: { ...process.env, HOME: homeOf(root) }, stdio: "ignore" });
    });
    assert.equal(code, 130, log);
    assert.throws(() => process.kill(Number(readFileSync(pidFile, "utf8")), 0), { code: "ESRCH" }, "the session still runs");
    await nextRunGoesOn(root, [], HUNT);
  });

  // A session that acts out its step and then stays, as one that still writes its last message. A Codex one answers the
  // stop with exit 0, so only the stop itself says that its work is not to be accepted.
  const staying = (root, backend) => {
    const session = state(root, "staying.sh"), pidFile = state(root, "session.pid");
    writeFileSync(session, `#!/bin/bash\n"${process.execPath}" "${path.join(KIT, "test-fixtures", `fake-${backend}.mjs`)}" "$@" || exit\n[ -e "${state(root, "armed")}" ] || exit 0\nrm "${state(root, "armed")}"\necho $$ > "${pidFile}.new"; mv "${pidFile}.new" "${pidFile}"\n${backend === "codex" ? "trap 'kill $!; exit 0' TERM INT; sleep 300 & wait" : "exec sleep 300"}\n`);
    chmodSync(session, 0o755);
    return {
      env: { ...(backend === "codex" ? CODEX : {}), [`AUTOBUILD_${backend.toUpperCase()}_BIN`]: session },
      stopIt: async (loop) => {
        while (!existsSync(pidFile) && loop.exitCode === null && loop.signalCode === null) await new Promise((resolve) => setTimeout(resolve, 20));
        if (ctrlC) process.kill(-loop.pid, "SIGINT"); else execFileSync("bash", ["-c", signal(loop.pid)], { env: { ...process.env, HOME: homeOf(root) }, stdio: "ignore" });
      },
      assertEnded: () => assert.throws(() => process.kill(Number(readFileSync(pidFile, "utf8")), 0), { code: "ESRCH" }, "the session still runs"),
    };
  };
  const change = (file, from, to) => { const text = readFileSync(file, "utf8"); assert.ok(text.includes(from)); writeFileSync(file, text.replace(from, to)); };
  const later = (root) => [{ name: "later gate", command: `touch "${state(root, "gate-ran")}"` }];

  stopTest("a session that has committed its feature leaves no feature passed without a gate", async (root) => {
    // Its own tests run before the commit in the session, after it in the loop.
    writeFileSync(path.join(root, "runner.sh"), `! git log -1 --format=%s | grep -q '^feat(F-1)' || touch "${state(root, "own-tests-ran")}"\n`);
    git(root, "add", "runner.sh");
    configure(root, { claudeGate: "host", gate: later(root), runners: { unit: { group: "unit", command: `bash "${root}/runner.sh"` } } });
    const { env, stopIt, assertEnded } = staying(root, "claude");
    const { code, log } = await runLoop(root, [{ build: "F-1" }], env, stopIt);
    assert.equal(code, 130, log);
    assertEnded();
    assert.equal(existsSync(state(root, "gate-ran")), false, "no gate starts after the stop");
    assert.equal(existsSync(state(root, "own-tests-ran")), false, "no test run starts after the stop");
    assert.equal(passes(root), false);
    assert.match(subjects(root), /^chore\(autobuild\): F-1 was not gated, the run was stopped; passes reverted\nfeat\(F-1\): built\n/);
    assert.equal(feedback(root), "");
    assert.equal(git(root, "status", "--porcelain"), "");
    assert.deepEqual(readdirSync(path.join(homeOf(root), ".local/state/pandastack/autobuild/host")), [], "the run is still listed");
    await nextRunGoesOn(root);
    assert.ok(existsSync(state(root, "gate-ran")), "the next run gates it");
  });

  stopTest("a session whose Stop hook has gated its feature", async (root) => {
    configure(root, { gate: later(root) });
    const { env, stopIt } = staying(root, "claude");
    const { code, log } = await runLoop(root, [{ build: "F-1", stopHook: true }], env, stopIt);
    assert.equal(code, 130, log);
    assert.ok(existsSync(state(root, "gate-ran")), "the hook's gate ran");
    // Ctrl-C reaches a hook's gate as well, so what that one says does not count then.
    assert.equal(passes(root), !ctrlC);
    await nextRunGoesOn(root);
  });

  stopTest("a session that marked its feature and did not commit it", async (root) => {
    configure(root, {});
    const { env, stopIt } = staying(root, "claude");
    change(env.AUTOBUILD_CLAUDE_BIN, "[ -e", `[ ! -e "${state(root, "armed")}" ] || git reset -q --soft HEAD~1\n[ -e`);
    const { code, log } = await runLoop(root, [{ build: "F-1" }], env, stopIt);
    assert.equal(code, 130, log);
    assert.equal(passes(root), false);
    assert.ok(existsSync(path.join(root, "F-1.done")), "the work is kept");
    await nextRunGoesOn(root);
  });

  stopTest("a Codex session accepts nothing and starts no gate", async (root) => {
    configure(root, { gate: later(root) });
    const { env, stopIt, assertEnded } = staying(root, "codex");
    const { code, log } = await runLoop(root, [{ build: "F-1" }], env, stopIt);
    assert.equal(code, 130, log);
    assertEnded();
    assert.equal(existsSync(state(root, "gate-ran")), false);
    assert.equal(passes(root), false);
    assert.doesNotMatch(subjects(root), /feat\(F-1\)/);
    assert.ok(existsSync(path.join(root, "F-1.done")), "the work is kept");
    await nextRunGoesOn(root, undefined, CODEX);
  });

  stopTest("a session that leaves Git locked says that the flag is not committed", async (root) => {
    configure(root, { claudeGate: "host" });
    const { env, stopIt } = staying(root, "claude"), lock = path.join(root, ".git/index.lock");
    change(env.AUTOBUILD_CLAUDE_BIN, "[ -e", `[ ! -e "${state(root, "armed")}" ] || touch "${lock}"\n[ -e`);
    const { code, log } = await runLoop(root, [{ build: "F-1" }], env, stopIt);
    assert.equal(code, 130, log);
    assert.equal(passes(root), false);
    assert.match(log, /F-1 was not gated, the run was stopped; its passes flag is taken back in the working tree, but Git could not commit that: [\s\S]*index\.lock/);
    rmSync(lock);
    await nextRunGoesOn(root);
  });

  stopTest("a Codex session whose work the provider declined does not hide that", async (root) => {
    const { env, stopIt, assertEnded } = staying(root, "codex");
    change(env.AUTOBUILD_CODEX_BIN, " || exit", "");
    const { code, log } = await runLoop(root, [{ error: "This content was flagged for possible cybersecurity risk." }], env, stopIt);
    assert.equal(code, 15, log);
    assertEnded();
  });

  stopTest("a Codex review that was declined and has left other files", async (root) => {
    configure(root, reviewing);
    await runLoop(root, [{ build: "F-1" }], { ...CODEX, AUTOBUILD_MAX_SLEEP_MS: "0" });
    const { env, stopIt, assertEnded } = staying(root, "codex");
    change(env.AUTOBUILD_CODEX_BIN, " || exit", `; [ ! -e "${state(root, "armed")}" ] || touch "${root}/scratch.txt"`);
    const { code, log } = await runLoop(root, [{ error: "This content was flagged for possible cybersecurity risk." }], env, stopIt);
    assert.equal(code, 15, log);
    assertEnded();
    assert.match(log, /review: Codex review changed files beyond the progress file/);
  });

  for (const hook of [false, true]) stopTest(`a Codex review that has left other files${hook ? " and a Git hook" : ""}`, async (root) => {
    configure(root, reviewing);
    await runLoop(root, [{ build: "F-1" }], { ...CODEX, AUTOBUILD_MAX_SLEEP_MS: "0" });
    const { env, stopIt, assertEnded } = staying(root, "codex");
    const { code, log } = await runLoop(root, [{ review: true, files: { "scratch.txt": "x", ...(hook ? { ".git/hooks/pre-commit": "#!/bin/sh\n" } : {}) } }], env, stopIt);
    assert.equal(code, hook ? 4 : 130, log);
    assertEnded();
    if (!hook) assert.match(log, /review: Codex review changed files beyond the progress file/);
    assert.equal(existsSync(state(root, "loop.pid")), false);
  });

  for (const backend of ["claude", "codex"]) stopTest(`a ${backend} review session starts nothing more`, async (root) => {
    configure(root, { ...reviewing, ...(backend === "claude" ? { claudeGate: "host" } : {}), gate: later(root) });
    await runLoop(root, [{ build: "F-1" }], { ...(backend === "codex" ? CODEX : {}), AUTOBUILD_MAX_SLEEP_MS: "0" });
    const { env, stopIt, assertEnded } = staying(root, backend);
    rmSync(state(root, "gate-ran"));
    const { code, log } = await runLoop(root, [{ review: true }], env, stopIt);
    assert.equal(code, 130, log);
    assertEnded();
    assert.equal(existsSync(state(root, "gate-ran")), false, "no gate starts after the stop");
    assert.match(log, /review: comparing/);
    assert.doesNotMatch(log, /Done\.|final full gate/);
    await nextRunGoesOn(root, [{ review: true }], backend === "codex" ? CODEX : {});
  });

  for (const backend of ["claude", "codex"]) for (const [what, step, found] of [
    ["Git control files", { plant: ".git/hooks/pre-commit", files: { ".git/hooks/pre-commit": "#!/bin/sh\n" } }, /GIT CONTROL FILES CHANGED[\s\S]*pre-commit/],
    ["frozen files", { build: "F-1", files: { "tests/F-1.test": "weakened\n" } }, /FROZEN FILES CHANGED[\s\S]*tests\/F-1\.test/],
    ["Git control files in a review", { review: true, plant: ".git/hooks/pre-commit", files: { ".git/hooks/pre-commit": "#!/bin/sh\n" } }, /review: GIT CONTROL FILES CHANGED[\s\S]*pre-commit/],
  ]) stopTest(`a ${backend} session does not hide that it changed ${what}`, async (root) => {
    if (step.review) {
      configure(root, { ...reviewing, ...(backend === "claude" ? { claudeGate: "host" } : {}) });
      await runLoop(root, [{ build: "F-1" }], { ...(backend === "codex" ? CODEX : {}), AUTOBUILD_MAX_SLEEP_MS: "0" });
    }
    const { env, stopIt, assertEnded } = staying(root, backend);
    const { code, log } = await runLoop(root, [step], env, stopIt);
    assert.equal(code, 4, log);
    assert.match(log, found);
    assertEnded();
    assert.equal(existsSync(state(root, "loop.pid")), false);
  });

  // The next run would take a planted hook for the normal state, so a stop must not hide one.
  const HOOK = ".git/hooks/pre-commit";
  const plant = (root) => [{ name: "plant a hook and stop the loop", command: `printf '#!/bin/sh\\n' > "${root}/${HOOK}"; ${stopOnce(root)}` }];
  for (const [where, patch, script, env, prepare] of [
    ["a feature's host gate", { claudeGate: "host" }, [{ build: "F-1" }], {}],
    ["the Codex host gate", {}, [{ build: "F-1" }], CODEX],
    ["the PR handoff checks", { deliveryMode: "pr-first" }, [], {}, passEveryFeature],
    ["the hunt's host gate", { bughuntBase: "main" }, [], HUNT, passEveryFeature],
  ]) stopTest(`${where} does not hide that it changed Git control files`, async (root) => {
    configure(root, { ...patch, gate: plant(root), commitGate: plant(root) });
    prepare?.(root);
    const { code, log } = await runLoop(root, script, env);
    assert.equal(code, 4, log);
    assert.equal(existsSync(state(root, "loop.pid")) || existsSync(path.join(root, ".git/native-hunt.lock")), false);
  });

  stopTest("the Codex review gate does not hide that the review session changed Git control files", async (root) => {
    git(root, "config", "core.hooksPath", ".husky/_");
    writeFileSync(path.join(root, ".gitignore"), `${readFileSync(path.join(root, ".gitignore"), "utf8")}/.husky/_/\n`);
    configure(root, { ...reviewing, gate: step(root, afterFeature) });
    const { code, log } = await runLoop(root, [{ build: "F-1" }, { review: true, files: { ".husky/_/pre-commit": "#!/bin/sh\n" } }], CODEX);
    assert.equal(code, 4, log);
    assert.match(log, /GIT CONTROL FILES CHANGED[\s\S]*\.husky\/_\/pre-commit/);
  });

  if (ctrlC) stopTest("a step that answers with exit 0 is no pass, and is not remembered as one", async (root) => {
    const ran = state(root, "ran");
    configure(root, { claudeGate: "host", gateCache: true, gate: [{ name: "stop the loop", command: `echo ran >> "${ran}"; ${stopOnce(root).replace("exit 1", "exit 0")}` }] });
    const { code, log } = await runLoop(root, [{ build: "F-1" }]);
    assert.equal(code, 130, log);
    assert.equal(passes(root), false);
    await nextRunGoesOn(root);
    assert.ok(readFileSync(ran, "utf8").split("ran").length > 2, "the next run runs the step again");
  });

  if (ctrlC) stopTest("a gate, pressed twice, still exits 130 and reads no changed repository", async (root) => {
    for (const pause of [5, 20, 60]) {
      writeFileSync(state(root, "armed"), "");
      if (pause === 5) configure(root, { claudeGate: "host", gate: [{ name: "stop the loop", command: `touch "${state(root, "running")}"; ${stopOnce(root).replace("sleep 5", "exit 1")}` }] });
      rmSync(state(root, "running"), { force: true });
      const { code, log } = await runLoop(root, [{ build: "F-1" }], {}, async (loop) => {
        while (existsSync(state(root, "armed")) && loop.exitCode === null && loop.signalCode === null) await new Promise((resolve) => setTimeout(resolve, 2));
        await new Promise((resolve) => setTimeout(resolve, pause));
        try { process.kill(-loop.pid, "SIGINT"); } catch { /* it has ended */ }
      });
      assert.equal(code, 130, `${pause} ms: ${log}`);
      assert.equal(passes(root), false);
    }
    await nextRunGoesOn(root);
  });

  if (ctrlC) stopTest("gate steps that run side by side judges none of them", async (root) => {
    configure(root, { claudeGate: "host", gateConcurrency: 2, gate: [{ name: "one", command: `${stopOnce(root)}; sleep 1`, resources: ["a"] }, { name: "two", command: "sleep 1", resources: ["b"] }] });
    const { code, log } = await runLoop(root, [{ build: "F-1" }]);
    assert.equal(code, 130, log);
    assert.match(subjects(root), /^chore\(autobuild\): F-1 was not gated/);
    assert.equal(feedback(root), "");
    await nextRunGoesOn(root);
  });
}
