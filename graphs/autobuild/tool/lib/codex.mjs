import { withTrackedRun } from '../../../../core/skills/run-records/tracking.mjs';
import { autobuildTracking } from '../../../../core/skills/native-runtime/adapters.mjs';
// Codex sessions use the saved CLI login. No Claude flags, hooks or API fallback.
// The argv and the spawn are core's (CP-09e2, D129); this file keeps autobuild's choices and prompt.
import { codexExecArgs, reviewGateArgs, runCodexExec } from '../../../../core/skills/native-runtime/codex-exec.mjs';
import { SPAWN_FAILED_EXIT, openPrivateLog } from '../../../../core/skills/native-runtime/supervise.mjs';
import { readBuilderSandbox } from '../../../../core/skills/native-runtime/codex-mode.mjs';
import { trustedReviewGate } from '../../../hunt/skills/bughunt/codex-hook.mjs';
import { validateConcurrency } from "../../../../scripts/agent-config.mjs";
import { closeSync, writeFileSync } from "node:fs";
import { buildEnv, evidencePromptLine } from "./proc.mjs";
import { observeContextLaunch } from './context-receipt.mjs';

// `rules` replaces the autobuild session rules for another driver (/build-app); the default is unchanged.
export function codexArgs(config, { prompt, appendSystemPrompt = "", role = "builder", outputFile, schemaFile, rules: rulesOverride, reviewGate } = {}) {
  const probe = role === "probe";
  // ignoreUserConfig: false keeps user hooks running; the Codex review gate is one (D128 decision 3).
  const args = codexExecArgs({
    sandbox: probe ? "read-only" : "workspace-write", ignoreUserConfig: false,
    // Only a session that carries the checked gate itself runs without the sandbox.
    ...(reviewGate ? { unsandboxed: true, reviewGate } : {}),
    model: probe ? config.probeModel : config.model, reasoningEffort: probe ? "high" : config.codex.reasoningEffort,
    // Always sent: a missing value is an error, as before, never a dropped flag.
    subagentModel: config.subagentModel, maxConcurrentSubagents: validateConcurrency(config.maxConcurrentSubagents),
    ...(outputFile ? { outputFile } : {}), ...(schemaFile ? { schemaFile } : {}),
  });
  const rules = rulesOverride !== undefined && !probe ? rulesOverride : probe ? "Do not use tools. Reply OK." : [
    "AUTOBUILD CODEX BACKEND: Read AGENTS.md and CLAUDE.md if present, and the project spec/contracts.",
    "No human is present. Do the authorized work without questions. Never push, change branches, edit git control files, or launch Claude.",
    `Frozen paths (never edit): ${JSON.stringify(config.frozen)}. Writable exceptions: ${JSON.stringify(config.writable)}.`,
    "Leave git staging, commits and feature passes flags to the outer harness. This overrides the Claude-specific mark-passed/commit/Stop-hook procedure.",
    config.deliveryMode === "pr-first"
      ? "Run focused acceptance, fix failures, append the required progress entry, and stop. The outer harness reruns the commit gate; full regressions and broad review remain pending for the PR."
      : "Run tests, fix failures, append the required progress entry, and stop. The outer harness reruns the full gate and commits only verified work.",
    `If delegating, use ${config.subagentModel} for subagents. Keep them on this working copy with separate files.`,
    evidencePromptLine(config),
  ].join("\n");
  return { args, input: `${prompt}\n\n${appendSystemPrompt}\n\n${rules}\n` };
}

export async function runCodex(config, options, track = (child) => child) {
  if (options.role === "probe") return runCodexWork(config, options, track);
  return withTrackedRun(autobuildTracking(config, "session"), () => runCodexWork(config, options, track));
}

// The review gate a session without Codex's sandbox must carry, or undefined for a session that keeps the sandbox. Only a
// builder can lose it, only by the owner's machine setting, read from this process's own environment (never the project's),
// and only when Codex reports the owner's gate trusted. The session gets exactly the hook that was checked, so an uninstall
// after the check cannot take it away. Throws the reason when the gate cannot be relied on.
async function unsandboxedGate(config, role, env) {
  if (role !== "builder") return undefined;
  const { builderSandbox, reason } = readBuilderSandbox({ env: process.env, repoValue: config.codex.builderSandbox });
  if (reason) console.error(`autobuild: ${reason}`);
  if (builderSandbox === "on") return undefined;
  for (const name of ["HOME", "CODEX_HOME", "PANDASTACK_CODEX_SKILLS_DIR"]) {
    if (env[name] !== process.env[name]) throw new Error(`the review gate cannot be relied on: the project's environment sets ${name}`);
  }
  return trustedReviewGate({ codexBin: config.codexBin, env, gateArgs: reviewGateArgs });
}

// A session that must not start ends like one that could not: exit 127, an empty log, and the reason in its error log.
function refuseToStart(logFile, message) {
  console.error(`autobuild: ${message}`);
  closeSync(openPrivateLog(logFile));
  const fd = openPrivateLog(`${logFile}.stderr`);
  try { writeFileSync(fd, `${message}\n`); } finally { closeSync(fd); }
  return SPAWN_FAILED_EXIT;
}

async function runCodexWork(config, options, track) {
  // A Codex session says which provider it is: a parent or project env.vars PANDASTACK_PROVIDER=claude
  // must not make the tools the session runs take Claude. core drops a parent's CODEX_THREAD_ID.
  const env = buildEnv(config, { AUTOBUILD_BACKEND: "codex", PANDASTACK_PROVIDER: "codex", AUTOBUILD_ACTIVE: "1", AUTOBUILD_ROLE: options.role, AUTOBUILD_DELIVERY_MODE: config.deliveryMode ?? "full" });
  let reviewGate;
  try { reviewGate = await unsandboxedGate(config, options.role, env); }
  catch (error) { return refuseToStart(options.logFile, `The builder was not started: ${error.message}`); }
  const { args, input } = codexArgs(config, { ...options, reviewGate });
  options.beforeLaunch?.();
  const minutes = options.role === "probe" ? 2 : config.codex.sessionTimeoutMinutes;
  return runCodexExec(config.codexBin, args, {
    cwd: config.root, env, input, logFile: options.logFile,
    // core takes whole milliseconds; a configured fraction of a minute is rounded up.
    timeoutMs: Math.ceil(minutes * 60_000),
    // The caller's tracking and the context receipt see the child before its prompt is written.
    onSpawn: (child) => { track(child); return observeContextLaunch(child, options, { stdin: true }); },
  });
}

// The hunt's native runner builds its argv with core's codexExecArgs through this path (CP-09f): an import
// under core/skills/ from bughunt would be a declared install dependency, and bughunt declares none.
export { codexExecArgs };
// The reader lives in core; this path is kept so existing imports resolve.
export { readCodexResult } from '../../../../core/skills/native-runtime/codex-result.mjs';
