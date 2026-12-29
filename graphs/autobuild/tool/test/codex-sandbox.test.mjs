// The owner's machine setting for Codex's sandbox reaches autobuild's builder sessions only, and an unsandboxed one starts
// only when Codex itself reports the review gate trusted, and carries that gate on its command line. The codex here is a stub that records its arguments.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { KIT, project, run } from "../test-fixtures/project.mjs";
import { loadConfig } from "../lib/config.mjs";
import { runCodex } from "../lib/codex.mjs";
import { MODE_FILE } from "../../../../core/skills/native-runtime/codex-mode.mjs";
import { ourHook } from "../../../hunt/skills/bughunt/codex-hook.mjs";
import { runSliceSession } from "../../../build/skills/build-app/driver/codex-session.mjs";

const BYPASS = "--dangerously-bypass-approvals-and-sandbox";
const OFF = '{"builderSandbox":"off"}';
const SESSION_KEY = "/<session-flags>/config.toml:pre_tool_use:0:0", SESSION_HASH = `sha256:${"b".repeat(64)}`;
const gateIn = (home) => path.join(home, ".agents/skills/bughunt/gate.mjs");

// Codex lists the hook given with -c as the session's own; `session` changes that entry.
function machine({ setting, hook = {}, session = {} }) {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), "codex-sandbox-")));
  const gate = gateIn(home), hooksFile = path.join(home, ".codex/hooks.json"), bin = path.join(home, "codex");
  for (const file of [gate, hooksFile, path.join(home, MODE_FILE)]) mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(gate, "");
  writeFileSync(hooksFile, JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [ourHook(gate)] }] } }));
  if (setting) writeFileSync(path.join(home, MODE_FILE), setting);
  const listed = { key: `${hooksFile}:pre_tool_use:0:0`, source: "user", command: ourHook(gate).command, trustStatus: "trusted", currentHash: `sha256:${"a".repeat(64)}`, ...hook };
  writeFileSync(bin, `#!${process.execPath}
if (process.argv[2] !== 'app-server') {
  require('node:fs').appendFileSync(${JSON.stringify(path.join(home, "calls"))}, JSON.stringify(process.argv.slice(2)) + '\\n')
  // In a whole run, the shared fake codex does the session's work; it insists on a --sandbox argument.
  if (process.env.FAKE_CLAUDE_SCRIPT) { process.argv.push('--sandbox', 'none'); import(${JSON.stringify(path.join(KIT, "test-fixtures", "fake-codex.mjs"))}) }
}
else require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line)
  const given = /command=("(?:[^"\\\\]|\\\\.)*")/.exec(process.argv.join(' '))
  const own = given ? [{ key: ${JSON.stringify(SESSION_KEY)}, source: 'sessionFlags', matcher: 'Bash', command: JSON.parse(given[1]), currentHash: ${JSON.stringify(SESSION_HASH)}, ...${JSON.stringify(session)} }] : []
  if (id) console.log(JSON.stringify({ id, result: method === 'hooks/list' ? { data: [{ hooks: [${JSON.stringify(listed)}, ...own] }] } : {} }))
})
`);
  chmodSync(bin, 0o755);
  return { home, bin };
}

// Runs one session with the machine's HOME as this process's own; `vars` and `codex` come from the project's autobuild.json.
async function session({ role = "builder", vars = {}, codex = {}, launch = runCodex, atLaunch = () => {}, ...on }) {
  const m = machine(on), root = project(["F-1"]), file = path.join(root, "autobuild.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), env: { vars }, codex }));
  const names = ["HOME", "CODEX_HOME", "PANDASTACK_CODEX_SKILLS_DIR", "PANDASTACK_REVIEW_GATE", "PANDASTACK_GATE_GH"];
  const saved = names.map((name) => [name, process.env[name]]);
  for (const name of names) delete process.env[name];
  process.env.HOME = m.home;
  try {
    const config = loadConfig(root, { ...process.env, AUTOBUILD_BACKEND: "codex", AUTOBUILD_CODEX_BIN: m.bin });
    const logFile = path.join(root, "session.jsonl");
    let launches = 0;
    const code = await launch(config, { role, prompt: "build", logFile, beforeLaunch: () => { launches += 1; atLaunch(m.home); } });
    const calls = existsSync(path.join(m.home, "calls")) ? readFileSync(path.join(m.home, "calls"), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
    return { home: m.home, code, calls, launches, stderr: readFileSync(`${logFile}.stderr`, "utf8"), files: readdirSync(root) };
  } finally {
    for (const [name, value] of saved) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
}
const recorded = (r) => r.files.filter((name) => name.endsWith(".unsandboxed")).length;
const sandboxOf = (r) => { assert.equal(r.calls.length, 1); const [argv] = r.calls; return argv.includes(BYPASS) ? "none" : argv[argv.indexOf("--sandbox") + 1]; };

test("with the setting off, a builder session loses its sandbox, keeps the user's hooks and is recorded", async () => {
  const r = await session({ setting: OFF });
  assert.deepEqual([r.code, sandboxOf(r), r.launches, recorded(r)], [0, "none", 1, 1]);
  assert.ok(!r.calls[0].includes("--ignore-user-config"), "Codex would drop the gate's trust");
  assert.ok(!r.calls[0].includes("--sandbox"));
});

// The exact hook the check returned: its command, which blocks when the gate file is gone, and the hash Codex gave for it.
function carriesGate(argv, home) {
  const at = argv.indexOf("--enable"), command = `node "${gateIn(home)}" || exit 2`;
  assert.ok(at > 0, "the session carries no gate");
  assert.deepEqual(argv.slice(at, at + 4), ["--enable", "hooks", "-c", `hooks={PreToolUse=[{matcher="Bash",hooks=[{type="command",command=${JSON.stringify(command)},timeout=30}]}],state={${JSON.stringify(SESSION_KEY)}={trusted_hash=${JSON.stringify(SESSION_HASH)}}}}`]);
}

test("an unsandboxed builder carries the checked gate, so an uninstall after the check cannot take it away", async () => {
  const uninstall = (home) => { rmSync(path.join(home, ".codex/hooks.json")); rmSync(gateIn(home)); };
  for (const atLaunch of [undefined, uninstall]) {
    const r = await session({ setting: OFF, ...(atLaunch ? { atLaunch } : {}) });
    assert.equal(sandboxOf(r), "none");
    carriesGate(r.calls[0], r.home);
  }
  assert.ok(!(await session({})).calls[0].includes("--enable"), "a sandboxed builder's arguments do not change");
});

test("a /build-app slice session follows the setting too", async () => {
  const launch = (config, { prompt, logFile }) => runSliceSession({ config, prompt, rules: "rules", logFile, reportFile: `${logFile}.report`, pidFile: `${logFile}.pid` });
  const r = await session({ setting: OFF, launch });
  assert.equal(sandboxOf(r), "none");
  carriesGate(r.calls[0], r.home);
});

test("review and probe sessions stay sandboxed whatever the setting says, and need no gate", async () => {
  for (const [role, sandbox] of [["review", "workspace-write"], ["probe", "read-only"], ["other", "workspace-write"]]) {
    const r = await session({ role, setting: OFF, hook: { trustStatus: "untrusted" } });
    assert.deepEqual([r.code, sandboxOf(r), recorded(r)], [0, sandbox, 0], role);
  }
});

test("with no setting, or one that is on, nothing changes and the gate is not asked for", async () => {
  for (const setting of [undefined, '{"builderSandbox":"on"}']) {
    const r = await session({ setting, hook: { trustStatus: "untrusted" } });
    assert.deepEqual([r.code, sandboxOf(r), r.stderr], [0, "workspace-write", ""]);
  }
});

test("an unclear setting keeps the sandbox on and says why", async (t) => {
  const said = t.mock.method(console, "error", () => {});
  const r = await session({ setting: "{" });
  assert.deepEqual([r.code, sandboxOf(r)], [0, "workspace-write"]);
  assert.match(said.mock.calls.map((c) => c.arguments.join(" ")).join("\n"), /must be exactly.*sandbox stays on/);
});

test("a project can force the sandbox on, and can never turn it off", async (t) => {
  t.mock.method(console, "error", () => {});
  for (const [setting, builderSandbox] of [[OFF, "on"], [OFF, "off"], [undefined, "off"], [OFF, null]]) {
    assert.equal(sandboxOf(await session({ setting, codex: { builderSandbox } })), "workspace-write", String(builderSandbox));
  }
  const other = machine({ setting: OFF });
  assert.equal(sandboxOf(await session({ vars: { HOME: other.home } })), "workspace-write", "the project's HOME is not the owner's");
});

test("an unsandboxed builder does not start unless the owner's own gate is trusted, and the log says why", async (t) => {
  t.mock.method(console, "error", () => {});
  const other = machine({});
  for (const [on, why] of [
    [{ hook: { trustStatus: "untrusted" } }, /untrusted/],
    [{ hook: { command: "node other" } }, /missing/],
    [{ session: { source: "user" } }, /did not accept/],
    [{ session: { currentHash: null } }, /did not accept/],
    [{ vars: { PANDASTACK_REVIEW_GATE: "0" } }, /PANDASTACK_REVIEW_GATE/],
    [{ vars: { HOME: other.home } }, /sets HOME/],
    [{ vars: { CODEX_HOME: path.join(other.home, ".codex") } }, /sets CODEX_HOME/],
    [{ vars: { PANDASTACK_CODEX_SKILLS_DIR: path.join(other.home, ".agents/skills") } }, /sets PANDASTACK_CODEX_SKILLS_DIR/],
  ]) {
    const r = await session({ setting: OFF, ...on });
    assert.deepEqual([r.code, r.calls, r.launches, recorded(r)], [127, [], 0, 0], String(why));
    assert.match(r.stderr, why);
    assert.match(r.stderr, /builder was not started/);
  }
});

// A whole `autobuild run` with the setting off.
function wholeRun(steps, on = {}) {
  const m = machine({ setting: OFF, ...on });
  return run(project(["F-1"]), steps, { HOME: m.home, CODEX_HOME: undefined, PANDASTACK_CODEX_SKILLS_DIR: undefined, PANDASTACK_REVIEW_GATE: undefined, PANDASTACK_GATE_GH: undefined,
    AUTOBUILD_BACKEND: "codex", AUTOBUILD_CODEX_BIN: m.bin, AUTOBUILD_CLAUDE_BIN: "/no/claude" });
}

test("the host still gates an unsandboxed builder's work, and stops at edits of frozen files, flags or git control files", () => {
  const good = wholeRun([{ build: "F-1" }]);
  assert.equal(good.code, 0, good.out);
  assert.ok(good.calls[0].args.includes(BYPASS));
  assert.match(good.out, /host gate: PASS/);
  for (const bad of [{ tamper: true }, { flags: true }, { files: { ".git/hooks/pre-commit": "#!/bin/sh\n" } }]) {
    const r = wholeRun([{ build: "F-1", ...bad }]);
    assert.ok(r.calls[0].args.includes(BYPASS));
    assert.equal(r.code, 4, r.out);
  }
});

test("a run whose gate is not trusted starts no builder, builds nothing, says why and ends", () => {
  const r = wholeRun([{ build: "F-1" }], { hook: { trustStatus: "untrusted" } });
  assert.deepEqual(r.calls, []);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /The builder was not started: the review gate is untrusted/);
});
