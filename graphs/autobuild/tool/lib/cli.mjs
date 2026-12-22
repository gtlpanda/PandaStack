import { randomUUID } from "node:crypto";
import { overlap } from "./overlap.mjs";
// autobuild: an autonomous, test-gated build loop for Claude Code or Codex projects.
// Usage: autobuild <command> [args]   (run from anywhere inside a project with autobuild.json)

import { spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyBilling, CONFIG_FILE, findProjectRoot, loadConfig, statePath } from "./config.mjs";
import { defaultBackendFor, withHostBackendHint } from "./host-backend.mjs";
import { blockedClosure, countPassing, featureById, nextFeature, readBlockers, readFeatures, readProgress, writeFeatures } from "./features.mjs";
import { failureExcerpt, gateStepLines, parseShard, runGate } from "./gate.mjs";
import { observe, registry, branch } from "./registry.mjs";
import { reap, sandbox } from "./sandbox.mjs";
import { runLoop } from "./loop.mjs";
import { huntEnabled, huntStatus } from "./bughunt.mjs";
import { readSession } from "./session.mjs";
import { runFeatureTests } from "./tests.mjs";
import { tail } from "./proc.mjs";
import { readTimings, timingLine } from "./gate-timings.mjs";
import { isOurs } from "../../../build/skills/build-app/driver/proc.mjs";
import { evidenceManifest, verifyEvidence } from "./evidence.mjs";
import { flushDecisionOutput } from '../../../../core/skills/decisions/output.mjs';
import { CLAUDE_ONLY_CONTROLS } from '../../../../core/skills/native-runtime/claude-only-controls.mjs';

const HOME = path.resolve(import.meta.dirname, "..");

const HELP = `autobuild — autonomous, test-gated build loop for Claude Code or Codex

  autobuild mac <command>           manage isolated loops in the dedicated Lima guest (see MAC.md)
  autobuild run [--backend claude|codex] [--model MODEL] [--max-iterations N] [--delivery-mode full|pr-first] [--wait|--no-wait] [--site-qa-browser]   run the loop (one headless session per feature); no backend flag: autobuild.json, AUTOBUILD_BACKEND, else the app you are in (Codex CLI or Claude Code)
  autobuild doctor --peer PATH [--backend claude|codex]   test two independent sandbox clones without starting builds
  autobuild next                       print the feature the next session builds
  autobuild status --all [--json]      list host and sandbox loops for this OS user
  autobuild stop <run>                request a stop by exact registry ID
  autobuild status                     passing count, next feature, blockers, last log lines
  autobuild test <ID> [ID...]          run features' frozen acceptance tests
  autobuild check [--phase full|commit] [--feature ID] [--base SHA] [--fail-fast] [--json] [--skip-browser] [--scope full|affected] [--shard i/n]
                                       run the full gate
  autobuild mark-passed <ID>           rerun a feature's test; set passes:true only if it passes
  autobuild init [--backend claude|codex] scaffold autobuild.json, PROGRESS.md and the CLAUDE.md rules (default backend: the app you are in)
  autobuild selftest                   test the kit (limit parsing, guard) against this machine
  autobuild evidence manifest [--out FILE]   hash every file in the evidence dir (JSON, to commit instead of the files)
  autobuild evidence verify FILE       check the evidence dir against a manifest
  autobuild ci discover [--refresh] [--json]   profile the repo's languages, tests, CI and gate (stored per machine)
  autobuild ci history [--from-gh [--repo o/r] [--limit N] | --import FILE] [--json]   fetch (gh), import or show CI attempts
  autobuild ci metrics [--workflow NAME] [--window N] [--json]   wall, queue, critical path, cost and flakes from stored history
  autobuild ci apply [--dry-run] [--shards N] [--json]   recalibrate gate shardWeight from measured durations (only if the slowest shard gets faster)
  autobuild ci analyze [--json]   findings over the profile, stored history and gate (proposals; only shard weights may be applied)
  autobuild ci validate [--tier fast|full] [--base REF] [--fail-fast] [--json]   fast tier: gate steps the change since the merge-base touches (not merge validation)
  autobuild ci baseline [--capture] [--fail-on-regression] [--json]   capture a CI baseline, or compare recent runs with it
  autobuild ci compare --before FILE --after FILE [--json]   wall deltas between two baselines; exits 1 when a check, test step or gate step was removed
  autobuild ci triggers [--explicit] [--json]   offline lifecycle triggers (onboarding, CI or config change, regression, repeated failures); writes nothing
  autobuild ci report [--json] [--out FILE]   the per-repository CI report (Markdown, or JSON); applies nothing; --out refuses .git, links and directories
  autobuild ci status [--json]   whether local fast/full validation and stored CI results are current for HEAD, and what to run next; writes nothing, never calls gh

Exit codes of \`run\`: 0 verified completion or PR-first handoff, 2 no progress, 3 blocked, 4 frozen files changed, 5 preflight,
6 total budget, 7 max iterations, 8 usage limit resets too far away, 9 billing, 10 auth,
11 another loop running, 12 the bug hunt needs a human, 13 the final review did not finish,
14 managed decision stopped, 15 provider refusal (nonretryable), 16 final full gate failed, 17 capacity unavailable (--no-wait), 130 interrupted.
Docs: ${path.join(HOME, "README.md")}`;

/** "yes (pid N)" only while that pid is a live autobuild loop; a leftover pid file says so. */
export function loopState(pidFile) {
  if (!existsSync(pidFile)) return "no";
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  if (Number.isInteger(pid) && pid > 0 && isOurs(pid, path.join(HOME, "lib", "cli.mjs"))) return `yes (pid ${pid})`;
  return `no (stale pid file: pid ${pid || "unreadable"} is not a running autobuild loop)`;
}

/** Status lines: build time against check time for the last iterations, and the last gate run step by step. */
export function timingReport(records) {
  const lines = [];
  const iterations = records.filter((record) => record.type === "iteration").slice(-5);
  if (iterations.length) {
    lines.push("build vs check time (last iterations):");
    for (const entry of iterations) lines.push(`  ${entry.feature} ${entry.outcome}: ${timingLine(entry)}${entry.gateSeconds > entry.sessionSeconds ? "  WARNING: checking took longer than building" : ""}`);
  }
  const gate = records.filter((record) => record.type === "gate").at(-1);
  if (gate) {
    lines.push(`last gate run (${gate.at}, ${gate.caller}, ${gate.feature ?? "no feature"}, ${gate.scope ?? "full"}): ${gate.ok ? "PASS" : "FAIL"} in ${gate.wallSeconds}s`);
    for (const step of [...gate.steps].sort((a, b) => b.seconds - a.seconds).slice(0, 12)) lines.push(`  ${step.ok ? "PASS" : "FAIL"} ${String(step.cached ? "cached" : `${step.seconds}s`).padStart(7)}  ${step.name}`);
    if (gate.steps.length > 12) lines.push(`  … ${gate.steps.length - 12} faster steps`);
    // Records written before sharding have no skipReasons; path selection was the only reason then.
    for (const name of gate.skipped ?? []) {
      const why = gate.skipReasons?.[name];
      lines.push(`  SKIP          ${name} (${typeof why === "string" && why.startsWith("runs in shard") ? why : "no path match"})`);
    }
    for (const name of gate.notRun ?? []) lines.push(`  ----          ${name} (not run)`);
  }
  return lines;
}

function flag(args, name) {
  return args.includes(name);
}
function value(args, name) {
  const index = args.indexOf(name);
  if (index >= 0 && (!args[index + 1] || args[index + 1].startsWith("--"))) throw new Error(`${name} requires a value`);
  return index >= 0 ? args[index + 1] : undefined;
}

// The last builder session, which `check` falls back to for its feature and base when none is
// given. A session whose feature is not in the current features file (featuresFile changed since
// that run) is ignored with a note, instead of failing every check with "Unknown feature id".
function sessionBuilder(config, session) {
  if (session?.role !== "builder") return null;
  if (readFeatures(config).features.some((feature) => feature.id === session.featureId)) return session;
  console.error(`note: ignoring the last session's feature ${session.featureId}: it is not in ${config.featuresFile}`);
  return null;
}

export async function main(argv = process.argv.slice(2)) {
  const [command, ...args] = argv;
  if (command === "mac") {
    const child = spawnSync("bash", [path.join(HOME, "mac/client.sh"), ...args], { stdio: "inherit" });
    if (child.error) console.error(child.error.message);
    return child.status ?? 5;
  }
  if (command === "status" && args.includes("--all")) return registry(undefined, args.includes("--json"));
  if (command === "stop") return registry(args[0] ?? "");
  await reap();
  switch (command) {
    case "doctor": {
      if (args.includes("--site-qa-browser")) {
        console.error("FAIL --site-qa-browser is only available for sandbox runs.");
        return 5;
      }
      if (process.platform !== "linux") {
        console.error("FAIL concurrent sandboxes require Linux/WSL2 and rootless Podman. On macOS use autobuild mac doctor in a prepared Lima guest. Host runs remain available.");
        return 5;
      }
      const peer = value(args, "--peer");
      if (!peer) {
        console.error("FAIL specify a second independent clone with autobuild doctor --peer PATH");
        return 5;
      }
      const backend = value(args, "--backend");
      const configs = [findProjectRoot(), findProjectRoot(path.resolve(peer))].map(root => {
        const config = loadConfig(root, process.env, { backend, defaultBackend: defaultBackendFor({ flag: backend }) });
        applyBilling(config);
        return config;
      });
      if (configs[0].root === configs[1].root || configs[0].backend !== configs[1].backend ||
          configs.some(config => !Array.isArray(config.services) || !config.services.length) ||
          configs[0].services.map(s => s.listen).sort().join() !== configs[1].services.map(s => s.listen).sort().join()) {
        console.error("FAIL use two independent service clones with the same backend and ports");
        return 5;
      }
      const pair = randomUUID();
      const codes = await Promise.all(configs.map(config => sandbox(config, ["--no-wait"], branch(config.root), pair)));
      if (codes.some(code => code !== 0)) {
        console.error("FAIL sandbox preflight. Any checks that did not run remain unverified.");
        return 5;
      }
      console.log("PASS both sandbox probes finished and cleaned up");
      return 0;
    }
    case "run": {
      const backendFlag = value(args, "--backend");
      const hostBackend = defaultBackendFor({ flag: backendFlag });
      let config;
      try { config = loadConfig(undefined, process.env, { backend: backendFlag, defaultBackend: hostBackend, model: value(args, "--model"), deliveryMode: value(args, "--delivery-mode") }); }
      catch (error) {
        // Hint only when the host-derived default is what failed: the same config loads with claude.
        let claudeLoads = false;
        if (hostBackend && hostBackend !== "claude") {
          try { loadConfig(undefined, process.env, { defaultBackend: "claude", model: value(args, "--model"), deliveryMode: value(args, "--delivery-mode") }); claudeLoads = true; } catch { claudeLoads = false; }
        }
        throw claudeLoads ? withHostBackendHint(error, hostBackend) : error;
      }
      applyBilling(config);
      if (args.includes("--site-qa-browser") && (!huntEnabled(config) || config.deliveryMode !== "full")) {
        console.error("FAIL --site-qa-browser needs hunts enabled and delivery mode full");
        return 5;
      }
      const max = value(args, "--max-iterations");
      if (max) config.limits.maxIterations = Number(max);
      if (config.services !== undefined && !(Array.isArray(config.services) && !config.services.length)) return sandbox(config, args, branch(config.root));
      if (args.includes("--require-sandbox") || args.includes("--site-qa-browser")) {
        console.error("FAIL isolated runs require nonempty services. No host fallback.");
        return 5;
      }
      return observe(config, runLoop);
    }
    case "next": {
      const config = loadConfig();
      const doc = readFeatures(config);
      const blockers = readBlockers(readProgress(config));
      if (doc.features.length === 0) {
        console.log(JSON.stringify({ empty: true, message: `${config.featuresFile} lists no features` }));
        return 1;
      }
      const next = nextFeature(doc, blockers);
      if (next) {
        console.log(JSON.stringify({ id: next.id, title: next.title, test: next.test, testKind: next.testKind, contract: next.contract }, null, 2));
        return 0;
      }
      if (doc.features.every((feature) => feature.passes)) {
        console.log(JSON.stringify({ done: true, passing: doc.features.length, review: huntStatus(config) }));
        return 10;
      }
      console.log(JSON.stringify({ stuck: true, blocked: [...blockedClosure(doc, blockers)] }, null, 2));
      return 11;
    }
    case "status": {
      const config = loadConfig();
      const doc = readFeatures(config);
      const blockers = readBlockers(readProgress(config));
      const next = nextFeature(doc, blockers);
      console.log(`${countPassing(doc)}/${doc.features.length} features passing`);
      console.log(`delivery: ${config.deliveryMode}${config.deliveryMode === "pr-first" ? " (full PR checks and review pending; not merge-ready)" : ""}`);
      // Loaded on demand, like `autobuild ci`: other commands never load the ci-optimizer.
      const { statusLine } = await import("./ci/triggers.mjs");
      console.log(await statusLine(config));
      console.log(`next: ${next ? `${next.id} — ${next.title}` : "none"}`);
      const review = huntStatus(config);
      console.log(`review coverage: ${review.blocked ? "blocked" : review.hunted ? review.disposition : review.docsOnly ? "docs only" : "pending"}${review.dirty ? " (uncommitted changes are not reviewed)" : ""}`);
      if (review.reason) console.log(`review: ${review.reason}`);
      if (review.blocked && review.statusFile) {
        console.log(`retained status: ${review.statusFile}`);
        if (review.reportState === "current") console.log(`partial report: ${review.reportFile}`);
      }
      if (blockers.size) console.log(`blocked: ${[...blockers].join(", ")}`);
      const pidFile = statePath(config, "loop.pid");
      console.log(`loop running: ${loopState(pidFile)}`);
      const session = readSession(config);
      if (session) console.log(`last session: ${session.role} ${session.featureId}, started ${session.startedAt}, stop attempts ${session.stopAttempts ?? 0}`);
      for (const line of timingReport(readTimings(config))) console.log(line);
      const logsDir = path.join(config.root, config.logsDir);
      const loopLogs = existsSync(logsDir) ? readdirSync(logsDir).filter((name) => name.startsWith("loop-")).sort() : [];
      if (loopLogs.length) console.log(`\n${loopLogs.at(-1)}:\n${tail(readFileSync(path.join(logsDir, loopLogs.at(-1)), "utf8"), 1500)}`);
      return 0;
    }
    case "test": {
      const config = loadConfig();
      if (args.length === 0) throw new Error("usage: autobuild test <ID> [ID...]");
      const doc = readFeatures(config);
      let ok = true;
      for (const step of runFeatureTests(config, args.map((id) => featureById(doc, id)))) {
        console.log(`\n=== ${step.name}: ${step.ok ? "PASS" : "FAIL"} (${Math.round(step.ms / 1000)}s)`);
        console.log(step.ok ? tail(step.output, 1500) : failureExcerpt(step.output, 12000));
        ok &&= step.ok;
      }
      return ok ? 0 : 1;
    }
    case "check": {
      const config = loadConfig();
      const session = sessionBuilder(config, readSession(config));
      const summary = runGate(config, {
        phase: value(args, "--phase") ?? "full",
        featureId: value(args, "--feature") ?? session?.featureId ?? null,
        baseSha: value(args, "--base") ?? session?.baseSha ?? null,
        failFast: flag(args, "--fail-fast"),
        skipBrowser: flag(args, "--skip-browser") || flag(args, "--skip-e2e"),
        scope: value(args, "--scope") ?? "full",
        shard: parseShard(value(args, "--shard")),
      });
      if (flag(args, "--json")) {
        console.log(JSON.stringify(summary));
      } else {
        for (const line of gateStepLines(summary)) console.log(line);
        console.log(summary.ok ? `\n${summary.phase === "commit" ? "COMMIT GATE" : "GATE"}: PASS` : "\nGATE: FAIL");
        if (summary.deferred.length) console.log(`Pending PR checks: ${summary.deferred.map(step => step.name).join(", ")}`);
      }
      return summary.ok ? 0 : 1;
    }
    case "mark-passed": {
      const config = loadConfig();
      const id = args[0];
      if (!id) throw new Error("usage: autobuild mark-passed <ID>");
      const doc = readFeatures(config);
      const feature = featureById(doc, id);
      const failingDeps = (feature.dependencies ?? []).filter((dep) => !featureById(doc, dep).passes);
      if (failingDeps.length > 0) {
        console.error(`${id}: dependencies not passing yet: ${failingDeps.join(", ")}`);
        return 1;
      }
      for (const step of runFeatureTests(config, [feature])) {
        console.log(`=== ${step.name}: ${step.ok ? "PASS" : "FAIL"}`);
        if (!step.ok) {
          console.log(failureExcerpt(step.output, 12000));
          console.error(`${id}: acceptance test failed; passes stays false.`);
          return 1;
        }
      }
      await overlap(config, true);
      feature.passes = true;
      writeFeatures(config, doc);
      console.log(`${id}: acceptance test passed; ${config.featuresFile} now has passes: true. Commit it with the code (feat(${id}): …).`);
      return 0;
    }
    case "ci": {
      // Loaded on demand: the loop and the other commands never load the ci-optimizer.
      const { ciMain } = await import("./ci/command.mjs");
      return ciMain(args);
    }
    case "init":
      return init(value(args, "--backend") || process.env.AUTOBUILD_BACKEND || defaultBackendFor({ env: process.env }));
    case "evidence": {
      const config = loadConfig();
      const [action, file] = args;
      if (action === "manifest") {
        const json = `${JSON.stringify(evidenceManifest(config.evidenceDir), null, 2)}\n`;
        const out = value(args, "--out");
        if (out) writeFileSync(out, json); else process.stdout.write(json);
        return 0;
      }
      if (action === "verify" && file) {
        const result = verifyEvidence(config.evidenceDir, JSON.parse(readFileSync(file, "utf8")));
        for (const p of result.missing) console.log(`MISSING  ${p}`);
        for (const p of result.changed) console.log(`CHANGED  ${p}`);
        for (const p of result.extra) console.log(`EXTRA    ${p} (not in the manifest)`);
        console.log(result.ok ? "EVIDENCE: MATCHES" : "EVIDENCE: DIFFERS");
        return result.ok ? 0 : 1;
      }
      throw new Error("usage: autobuild evidence manifest [--out FILE] | autobuild evidence verify FILE");
    }
    case "selftest": {
      // The suite's gates keep their saved results in a state home of their own, not the user's.
      const stateHome = mkdtempSync(path.join(tmpdir(), "autobuild-selftest-state-"));
      try {
        const result = spawnSync(process.execPath, ["--test", ...readdirSync(path.join(HOME, "test")).filter((f) => f.endsWith(".test.mjs")).map((f) => path.join(HOME, "test", f))], { stdio: "inherit", env: { ...process.env, AUTOBUILD_STATE_HOME: stateHome } });
        return result.status ?? 1;
      } finally {
        rmSync(stateHome, { recursive: true, force: true });
      }
    }
    case undefined:
    case "help":
    case "--help":
    case "-h":
      console.log(HELP);
      return 0;
    default:
      console.error(`Unknown command: ${command}\n\n${HELP}`);
      return 2;
  }
}

function init(backend) {
  if (!["claude", "codex"].includes(backend)) throw new Error("backend must be claude or codex");
  const root = process.cwd();
  const created = [];
  if (!existsSync(path.join(root, CONFIG_FILE))) {
    copyFileSync(path.join(HOME, "templates", "autobuild.json"), path.join(root, CONFIG_FILE));
    if (backend === "codex") {
      const file = path.join(root, CONFIG_FILE);
      const config = JSON.parse(readFileSync(file, "utf8"));
      // No model ids (D137): the project takes the codex block of agent-config.json unless it sets its own.
      Object.assign(config, { backend });
      config.frozen.push("AGENTS.md", ".codex");
      // Codex enforces none of these, so a fresh Codex project would print "Not enforced on Codex" on every run.
      for (const key of CLAUDE_ONLY_CONTROLS) delete config.limits[key];
      writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
    }
    created.push(CONFIG_FILE);
  }
  if (!existsSync(path.join(root, "PROGRESS.md"))) {
    copyFileSync(path.join(HOME, "templates", "PROGRESS.md"), path.join(root, "PROGRESS.md"));
    created.push("PROGRESS.md");
  }
  const claudeMd = path.join(root, "CLAUDE.md");
  const section = readFileSync(path.join(HOME, "templates", "CLAUDE-section.md"), "utf8");
  const existing = existsSync(claudeMd) ? readFileSync(claudeMd, "utf8") : "";
  if (!existing.includes("## Autonomous build")) {
    appendFileSync(claudeMd, `${existing && !existing.endsWith("\n") ? "\n" : ""}\n${section}`);
    created.push("CLAUDE.md (Autonomous build section)");
  }
  if (backend === "codex") {
    const agents = path.join(root, "AGENTS.md");
    const existing = existsSync(agents) ? readFileSync(agents, "utf8") : "";
    if (!existing.includes("## Autobuild with Codex")) {
      appendFileSync(agents, "\n## Autobuild with Codex\nRead CLAUDE.md for the shared project rules. In AUTOBUILD_ACTIVE=1 sessions with AUTOBUILD_BACKEND=codex, leave features.json flags, git staging and commits to the outer harness. Implement, test, and append progress; the harness independently gates and commits. Do not invoke Claude or its hooks.\n");
      created.push("AGENTS.md (Codex rules)");
    }
  }
  const gitignore = path.join(root, ".gitignore");
  const ignore = existsSync(gitignore) ? readFileSync(gitignore, "utf8") : "";
  const missing = ["/logs/", "/.harness/"].filter((entry) => !ignore.split("\n").includes(entry));
  if (missing.length) {
    appendFileSync(gitignore, `${ignore && !ignore.endsWith("\n") ? "\n" : ""}\n# autobuild loop logs and session state\n${missing.join("\n")}\n`);
    created.push(".gitignore entries");
  }
  if (!existsSync(path.join(root, "features.json"))) {
    writeFileSync(path.join(root, "features.json"), `${JSON.stringify({ schemaVersion: 1, features: [] }, null, 2)}\n`);
    created.push("features.json (empty)");
  }
  console.log(created.length ? `Created: ${created.join(", ")}` : "Nothing to create; already initialised.");
  console.log(`Next: fill in ${CONFIG_FILE} (runners, gate, preflight, frozen), write the spec, features and frozen tests, then \`autobuild run --max-iterations 1\` as a dry run.\nThe setup playbook is the /autobuild skill.`);
  return 0;
}

// Compare real paths: the URL form percent-encodes a space or non-ASCII character, the argv path does not.
const isEntry = (() => {
  try {
    return Boolean(process.argv[1]) && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
})();
// Resolves once everything written to the stream so far has been handed to the OS, or the
// stream failed (a reader that closed early: EPIPE). On macOS stdout and stderr to a pipe are
// asynchronous, so process.exit() straight after a large write cut the output at the 64 KB pipe
// buffer (a truncated `--json`). The error listener keeps an early-closed reader from turning
// the exit code into an uncaught EPIPE.
function drained(stream) {
  return new Promise((resolve) => {
    stream.once("error", () => resolve());
    stream.write("", () => resolve());
  });
}

if (isEntry) {
  main()
    .catch((error) => {
      console.error(error instanceof Error ? error.message : error);
      return 1;
    })
    .then(async (code) => {
      try { await flushDecisionOutput(); } catch { /* Output cannot replace the workflow result. */ }
      // process.exit() stays: `run` can leave timers and children that would otherwise hold the
      // process open. Drain first so the exit cannot drop output.
      await Promise.all([drained(process.stdout), drained(process.stderr)]);
      process.exit(code ?? 0);
    });
}
