import { withTrackedRun } from '../../../../core/skills/run-records/tracking.mjs';
import { autobuildTracking } from '../../../../core/skills/native-runtime/adapters.mjs';
// Codex sessions use the saved CLI login. No Claude flags, hooks or API fallback.
// The argv and the spawn are core's (CP-09e2, D129); this file keeps autobuild's choices and prompt.
import { codexExecArgs, runCodexExec } from '../../../../core/skills/native-runtime/codex-exec.mjs';
import { validateConcurrency } from "../../../../scripts/agent-config.mjs";
import { buildEnv, evidencePromptLine } from "./proc.mjs";
import { observeContextLaunch } from './context-receipt.mjs';

// `rules` replaces the autobuild session rules for another driver (/build-app); the default is unchanged.
export function codexArgs(config, { prompt, appendSystemPrompt = "", role = "builder", outputFile, schemaFile, rules: rulesOverride } = {}) {
  const probe = role === "probe";
  // ignoreUserConfig: false keeps user hooks running; the Codex review gate is one (D128 decision 3).
  const args = codexExecArgs({
    sandbox: probe ? "read-only" : "workspace-write", ignoreUserConfig: false,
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

async function runCodexWork(config, options, track) {
  const { args, input } = codexArgs(config, options);
  // A Codex session says which provider it is: a parent or project env.vars PANDASTACK_PROVIDER=claude
  // must not make the tools the session runs take Claude. core drops a parent's CODEX_THREAD_ID.
  const env = buildEnv(config, { AUTOBUILD_BACKEND: "codex", PANDASTACK_PROVIDER: "codex", AUTOBUILD_ACTIVE: "1", AUTOBUILD_ROLE: options.role, AUTOBUILD_DELIVERY_MODE: config.deliveryMode ?? "full" });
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
export { resolveRunEndpoint } from '../../../../core/skills/native-runtime/run-endpoint.mjs';
// The reader lives in core; this path is kept so existing imports resolve.
export { readCodexResult } from '../../../../core/skills/native-runtime/codex-result.mjs';
