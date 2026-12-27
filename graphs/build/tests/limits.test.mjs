// limits.test.mjs: the /build-app driver classifies session outcomes with the one shared
// limits module (core/skills/native-runtime/limits.mjs). The module's own cases live in
// graphs/autobuild/tool/test/limits.test.mjs; these go through the driver's entry points
// (sessionVerdict for Claude, codexVerdict for Codex) with log files shaped like real ones.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "../../../scripts/workflow-harness.mjs";
import { sessionVerdict } from "../skills/build-app/driver/session.mjs";
import { codexVerdict } from "../skills/build-app/driver/codex-session.mjs";
console.log("== build-app driver: usage limits");

const SELF = fileURLToPath(import.meta.url);
const REPO = join(dirname(SELF), "..", "..", "..");
const dir = mkdtempSync(join(tmpdir(), "build-limits-"));
let n = 0;
// A Claude stream-json log whose last line is the result record, plus its stderr file.
function claudeLog(result, stderr = "") {
  const file = join(dir, `claude-${n++}`);
  writeFileSync(file, `${JSON.stringify({ type: "system", subtype: "init" })}\n${JSON.stringify({ type: "result", ...result })}\n`);
  writeFileSync(`${file}.stderr`, stderr);
  return file;
}
// A codex exec --json log, plus its stderr file.
function codexLog(events, stderr = "") {
  const file = join(dir, `codex-${n++}`);
  writeFileSync(file, events.map((event) => JSON.stringify(event)).join("\n"));
  writeFileSync(`${file}.stderr`, stderr);
  return file;
}
const missing = join(dir, "no-stop-failure.json");

function sourceFiles() {
  if (!existsSync(join(REPO, ".git"))) {
    // Source archives do not have an index or untracked worktree files.
    const files = [];
    const walk = at => {
      for (const entry of readdirSync(at, { withFileTypes: true })) {
        if (["node_modules", ".git", ".claude", "logs"].includes(entry.name)) continue;
        const path = join(at, entry.name);
        if (entry.isDirectory()) walk(path);
        else files.push(path);
      }
    };
    walk(REPO);
    return files;
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const result = spawnSync("git", ["-c", "core.fsmonitor=false", "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { cwd: REPO, env, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout: 15000 });
  assert.equal(result.status, 0, "cannot enumerate source files");
  return result.stdout.split("\0").filter(Boolean).map(path => join(REPO, path));
}

await test("Claude: the login failures autobuild recognises stop the build as auth, not as a slice failure", () => {
  // The result line a real overnight run got when every session started failing to log in.
  const cloudflare = claudeLog({ subtype: "success", is_error: true, api_error_status: 403, result: "Failed to authenticate. API Error: 403 Attention Required! | Cloudflare" });
  assert.equal(sessionVerdict(cloudflare, missing).kind, "auth");
  for (const result of ["OAuth refresh token expired; please sign in again", "API Error: 401 Unauthorized"]) {
    assert.equal(sessionVerdict(claudeLog({ subtype: "success", is_error: true, result }), missing).kind, "auth", result);
  }
});

await test("Codex: an unauthorized error on stderr is auth; the raw usage_limit_reached code is a usage limit", () => {
  const unauthorized = codexVerdict(codexLog([{ type: "turn.started" }], "Reading prompt from stdin...\nERROR: unexpected status 401 Unauthorized"));
  assert.equal(unauthorized.kind, "auth");
  assert.match(unauthorized.message, /401 Unauthorized/, "the stop message quotes the failing line, not the first one");
  assert.equal(codexVerdict(codexLog([{ type: "error", message: "usage_limit_reached" }])).kind, "usage_limit");
  assert.equal(codexVerdict(codexLog([{ type: "error", message: "You've hit your usage limit. Try again later." }])).kind, "usage_limit");
});

await test("lookalikes stay normal: a successful result that mentions a limit or a 401 is not an outcome", () => {
  const ok = claudeLog({ subtype: "success", is_error: false, result: "Added a 401 Unauthorized handler and a usage limit banner." });
  assert.equal(sessionVerdict(ok, missing).kind, "normal");
  const prose = codexLog([
    { type: "item.completed", item: { type: "agent_message", text: "401 Unauthorized and usage_limit_reached are now handled" } },
    { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } },
  ]);
  assert.equal(codexVerdict(prose).kind, "normal");
});

await test("one copy: only core/skills/native-runtime/limits.mjs defines the limit functions", () => {
  // Any way of defining one of the three names: a function declaration (async or not, exported or not)
  // or a binding. A re-export (`export { classifyOutcome } from ...`) and an import are not definitions.
  const defines = /\bfunction\s*\*?\s*(?:classifyOutcome|parseResetTime|planLimitWait)\s*\(|\b(?:const|let|var)\s+(?:classifyOutcome|parseResetTime|planLimitWait)\s*=/;
  const found = [];
  const ignored = existsSync(join(REPO, ".git")) ? mkdtempSync(join(REPO, ".dev-native-projects-")) : null;
  try {
    if (ignored) copyFileSync(join(REPO, "core", "skills", "native-runtime", "limits.mjs"), join(ignored, "limits.mjs"));
    for (const path of new Set(sourceFiles())) {
      if (path === SELF || !/\.(mjs|js|cjs)$/.test(path)) continue;
      if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue;
      if (defines.test(readFileSync(path, "utf8"))) found.push(relative(REPO, path));
    }
  } finally {
    if (ignored) rmSync(ignored, { recursive: true, force: true });
  }
  assert.deepEqual(found, [join("core", "skills", "native-runtime", "limits.mjs")]);
  assert.ok(defines.test("export async function classifyOutcome() {}") && defines.test("const planLimitWait = () => {}"));
  assert.ok(!defines.test('export { classifyOutcome } from "./limits.mjs"') && !defines.test("import { parseResetTime } from 'x'"));
});

rmSync(dir, { recursive: true, force: true });
