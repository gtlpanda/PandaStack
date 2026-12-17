// Project configuration: autobuild.json at the project root, merged over defaults.
// Env overrides (for one-off runs): AUTOBUILD_<NAME> or the legacy loop.sh names
// (MAX_ITERATIONS, MAX_TURNS, MAX_BUDGET_USD, NO_PROGRESS_LIMIT, REVIEW_EVERY, MODEL, SUBAGENT_MODEL).

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { readAgentConfig } from "../../../../scripts/agent-config.mjs";
import { validateDecisionConfig } from "../../../../core/skills/decisions/config.mjs";
import { codexModel } from "../../../../core/skills/native-runtime/codex-models.mjs";
import { CLAUDE_ONLY_CONTROLS } from "../../../../core/skills/native-runtime/claude-only-controls.mjs";
import { MANAGED_LAUNCH_DEFAULTS, resolveManagedLaunch, resolveManagedModels } from "../../../../core/skills/native-runtime/launch-settings.mjs";

export const CONFIG_FILE = "autobuild.json";

const STATIC_DEFAULTS = {
  featuresFile: "features.json",
  progressFile: "PROGRESS.md",
  stateDir: ".harness",
  logsDir: "logs",
  branch: null,
  prompt: "Read CLAUDE.md, SPEC.md, features.json, PROGRESS.md. Build the next feature.",
  systemPrompt: null,
  subagentModelForce: false,
  // Launch defaults: core's (launch-settings.mjs).
  probeModel: MANAGED_LAUNCH_DEFAULTS.probeModel,
  claudeBin: MANAGED_LAUNCH_DEFAULTS.claudeBin,
  backend: MANAGED_LAUNCH_DEFAULTS.backend,
  codexBin: MANAGED_LAUNCH_DEFAULTS.codexBin,
  codex: { ...MANAGED_LAUNCH_DEFAULTS.codex },
  hooks: "inject",
  bughunt: true,
  bughuntBase: null,
  limits: {
    maxIterations: 40,
    maxTurns: 200,
    maxBudgetUsd: 50,
    totalBudgetUsd: null,
    noProgressLimit: 3,
    reviewEvery: 5,
    finalReview: true,
    bughuntBudgetUsd: 100,
    bughuntTimeoutMinutes: 360,
    reviewMaxTurns: 80,
    reviewBudgetUsd: 25,
    maxStopBlocks: 6,
    maxLimitWaitHours: 26,
    limitMarginMinutes: 3,
    probeEveryMinutes: 30,
    transientWaitMinutes: 10,
    maxTransientRetries: 3,
    watchdogMaxWaitMs: 1_800_000,
    fullGateEvery: null,
    stopHookTimeoutSeconds: 2700,
  },
  env: { pathPrepend: [], ldLibraryPath: [], vars: {} },
  install: null,
  preflight: [],
  runners: {},
  gate: [],
  // Gate scheduling. These defaults are the gate as it always ran: one step at a time, in order, every time.
  gateConcurrency: 1,
  gateMinFreeMb: 1024,
  gateOrder: "config",
  gateCache: false,
  claudeGate: "hook",
  deliveryMode: "full",
  commitGate: [],
  browser: null,
  frozen: [],
  writable: ["PROGRESS.md", "DECISIONS.md"],
  allowedTools: [],
  disallowedTools: [
    "AskUserQuestion", "EnterPlanMode", "ExitPlanMode", "Skill", "Workflow", "Artifact", "SendUserFile", "PushNotification",
    "RemoteTrigger", "CronCreate", "ScheduleWakeup", "EnterWorktree", "WebFetch", "WebSearch", "mcp__*",
  ],
  reviewTools: [
    "Read", "Glob", "Grep", "Edit", "Write", "TodoWrite", "Agent", "Task",
    "Bash(git status*)", "Bash(git diff*)", "Bash(git log*)", "Bash(git show*)", "Bash(git add *)", "Bash(git commit *)",
    "Bash(autobuild *)", "Bash(ls*)", "Bash(cat *)", "Bash(head *)", "Bash(tail *)", "Bash(grep *)", "Bash(rg *)", "Bash(find *)", "Bash(wc *)", "Bash(jq *)",
  ],
  review: { prompt: null },
};

// Preserve lazy public defaults without consulting this installation when a caller
// supplies the central configuration belonging to another installation.
export const DEFAULTS = {
  ...STATIC_DEFAULTS,
  get model() { return readAgentConfig().claude.orchestrator.model; },
  get subagentModel() { return readAgentConfig().claude.subagents.model; },
  get maxConcurrentSubagents() { return readAgentConfig().maxConcurrentSubagents; },
};

const LEGACY_ENV = {
  maxIterations: ["AUTOBUILD_MAX_ITERATIONS", "MAX_ITERATIONS"],
  maxTurns: ["AUTOBUILD_MAX_TURNS", "MAX_TURNS"],
  maxBudgetUsd: ["AUTOBUILD_MAX_BUDGET_USD", "MAX_BUDGET_USD"],
  totalBudgetUsd: ["AUTOBUILD_TOTAL_BUDGET_USD", "TOTAL_BUDGET_USD"],
  noProgressLimit: ["AUTOBUILD_NO_PROGRESS_LIMIT", "NO_PROGRESS_LIMIT"],
  reviewEvery: ["AUTOBUILD_REVIEW_EVERY", "REVIEW_EVERY"],
};

// Claude-only caps. Codex reports tokens, not dollars, and has no turn cap, so a Codex run cannot enforce
// these; one it was given explicitly is named at launch instead (D128 decision 4). totalBudgetUsd is not
// named: a Codex run refuses it (resolveManagedConfig). An env value is named as written.
export function configuredClaudeOnlyCaps(raw, env) {
  const caps = [];
  for (const key of CLAUDE_ONLY_CONTROLS.filter((control) => control !== "totalBudgetUsd")) {
    const name = (LEGACY_ENV[key] ?? []).find((candidate) => env[candidate] !== undefined && env[candidate] !== "");
    if (name) caps.push({ key, value: env[name], source: name });
    else if (raw.limits?.[key] != null) caps.push({ key, value: raw.limits[key], source: CONFIG_FILE });
  }
  return caps;
}

export function expandHome(value) {
  if (typeof value !== "string") return value;
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return path.join(homedir(), value.slice(2));
  return value.replace(/^\$HOME(?=\/|$)/, homedir()).replace(/^\$\{HOME\}(?=\/|$)/, homedir());
}

/** The nearest directory at or above `start` that holds autobuild.json. */
export function findProjectRoot(start = process.cwd()) {
  let dir = path.resolve(start);
  for (;;) {
    if (existsSync(path.join(dir, CONFIG_FILE))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`No ${CONFIG_FILE} found in ${start} or any parent. Run \`autobuild init\` in the project root.`);
    dir = parent;
  }
}

export function loadConfig(root = findProjectRoot(), env = process.env, overrides = {}) {
  const file = path.join(root, CONFIG_FILE);
  const raw = JSON.parse(readFileSync(file, "utf8"));
  return resolveManagedConfig({ project: raw, env, overrides, root });
}

// Backend precedence is core's (launch-settings.mjs resolveManagedLaunch). loadConfig itself never looks at
// the host app (overrides.defaultBackend): only a command that is about to start a provider supplies it.

// Shared, read-only managed launch validation for the launcher and doctor.
export function resolveManagedConfig({ project: raw = {}, env = {}, overrides = {}, root, central = readAgentConfig() } = {}) {
  const config = {
    ...STATIC_DEFAULTS,
    model: central.claude.orchestrator.model,
    subagentModel: central.claude.subagents.model,
    maxConcurrentSubagents: central.maxConcurrentSubagents,
    ...raw,
    limits: { ...DEFAULTS.limits, ...(raw.limits ?? {}) },
    env: { ...DEFAULTS.env, ...(raw.env ?? {}) },
    review: { ...DEFAULTS.review, ...(raw.review ?? {}) },
    codex: { ...DEFAULTS.codex, ...(raw.codex ?? {}) },
    root,
  };
  for (const [key, names] of Object.entries(LEGACY_ENV)) {
    const name = names.find((candidate) => env[candidate] !== undefined && env[candidate] !== "");
    if (name) config.limits[key] = Number(env[name]);
  }
  config.deliveryMode = overrides.deliveryMode ?? env.AUTOBUILD_DELIVERY_MODE ?? config.deliveryMode;
  if (!["full", "pr-first"].includes(config.deliveryMode)) throw new Error('deliveryMode must be "full" or "pr-first"');
  if (!Array.isArray(config.commitGate) || config.commitGate.some(step => !step || typeof step.name !== "string" || !step.name.trim() || typeof step.command !== "string" || !step.command.trim())) {
    throw new Error("commitGate must be an array of named commands");
  }
  // Backend, models, binary, Codex session settings and concurrency: core's launch part, shared with the doctor.
  Object.assign(config, resolveManagedLaunch({ merged: config, project: raw, env, overrides, central }));
  if (config.backend === "codex") {
    if (config.limits.totalBudgetUsd != null) throw new Error("Codex does not report dollar cost; remove totalBudgetUsd and use maxIterations/sessionTimeoutMinutes instead");
    config.codexUnenforcedCaps = configuredClaudeOnlyCaps(raw, env);
  } else {
    validateClaudeCaps(config.limits);
  }
  if (config.decisions !== undefined) config.decisions = validateDecisionConfig(config.decisions);
  validateCiParityConfig(config);
  validateGateSchedule(config);
  if (raw.ciOptimizer !== undefined) validateCiOptimizer(raw.ciOptimizer);
  if (env.EXPECTED_BRANCH) config.branch = env.EXPECTED_BRANCH;
  config.env.pathPrepend = (config.env.pathPrepend ?? []).map(expandHome);
  config.env.ldLibraryPath = (config.env.ldLibraryPath ?? []).map(expandHome);
  // The config file and the harness state are always frozen for builders.
  config.frozen = [...new Set([CONFIG_FILE, config.featuresFile, config.stateDir, ...(config.backend === "codex" ? ["AGENTS.md", ".codex"] : []), ...(config.frozen ?? [])])];
  if (!["inject", "project"].includes(config.hooks)) throw new Error(`${CONFIG_FILE}: "hooks" must be "inject" or "project"`);
  config.evidence = validateEvidenceConfig(config.evidence);
  // Where sessions write verification, provenance and QA output: outside git, and not
  // frozen (the state dir is), so the default is under the gitignored logs dir.
  // The default joins like every other logsDir use, so it stays under the project root.
  if (root) config.evidenceDir = config.evidence.dir === undefined ? path.join(root, config.logsDir, "evidence") : path.resolve(root, config.evidence.dir);
  return config;
}

// The per-session caps a Claude launch passes as --max-turns and --max-budget-usd, and the hunt's deadline (core
// claude-exec.mjs refuses anything else), checked here so a bad value stops the run at load, not mid-run.
function validateClaudeCaps(limits) {
  // JSON.stringify would show NaN (an unreadable environment value) as null.
  const shown = (value) => (typeof value === "string" ? JSON.stringify(value) : String(value));
  for (const key of ["maxTurns", "reviewMaxTurns"]) {
    if (!Number.isSafeInteger(limits[key]) || limits[key] < 1) throw new Error(`limits.${key} must be a whole number of at least 1; got ${shown(limits[key])}`);
  }
  for (const key of ["maxBudgetUsd", "reviewBudgetUsd", "bughuntBudgetUsd", "bughuntTimeoutMinutes"]) {
    if (typeof limits[key] !== "number" || !Number.isFinite(limits[key]) || limits[key] <= 0) throw new Error(`limits.${key} must be a number above 0; got ${shown(limits[key])}`);
  }
}

export const WORKFLOW_DIR = ".github/workflows";
const text = (value) => typeof value === "string" && value.trim() !== "";

// Shape checks for ciParity / ciParityOptOut (resolved against the CI files in ci-parity.mjs).
// GitHub Actions: {workflow, steps: [{job, step}], skip?}. Any other CI: {ciFile, steps: [{name, run, cwd?, env?}], env?}.
function validateCiParityConfig(raw) {
  const { ciParity, ciParityOptOut } = raw;
  if (ciParityOptOut !== undefined && !text(ciParityOptOut)) throw new Error("ciParityOptOut must be a non-empty reason");
  if (ciParity === undefined) return;
  if (ciParityOptOut !== undefined) throw new Error("set either ciParity or ciParityOptOut, not both");
  if (!ciParity || typeof ciParity !== "object" || Array.isArray(ciParity)) throw new Error("ciParity must be an object");
  const github = ciParity.workflow !== undefined;
  if (github === (ciParity.ciFile !== undefined)) throw new Error("ciParity needs exactly one of workflow (GitHub Actions) or ciFile (any other CI)");
  const shared = ["steps", "lockFile", "excludeFlags", "suiteFlags", ...SCHEDULE_KEYS];
  const known = new Set(github ? ["workflow", "skip", ...shared] : ["ciFile", "env", ...shared]);
  const unknown = Object.keys(ciParity).filter((key) => !known.has(key));
  if (unknown.length) throw new Error(`ciParity has unknown keys: ${unknown.join(", ")}`);
  const relative = (value) => text(value) && !path.isAbsolute(value) && !value.split(/[\\/]/).includes("..");
  const stringMap = (value) => value === undefined || (value && typeof value === "object" && !Array.isArray(value) && Object.values(value).every((v) => typeof v === "string"));
  if (github) {
    if (!relative(ciParity.workflow) || !ciParity.workflow.startsWith(`${WORKFLOW_DIR}/`)) throw new Error(`ciParity.workflow must be a file under ${WORKFLOW_DIR}/`);
    if (!Array.isArray(ciParity.steps) || !ciParity.steps.length || ciParity.steps.some((s) => !s || !text(s.job) || !text(s.step) || Object.keys(s).some((k) => !["job", "step"].includes(k)))) {
      throw new Error('ciParity.steps must be a non-empty array of { "job", "step" }');
    }
    if (ciParity.skip !== undefined && (!Array.isArray(ciParity.skip) || ciParity.skip.some((s) => !s || !text(s.step) || !text(s.reason) || (s.job !== undefined && !text(s.job)) || Object.keys(s).some((k) => !["job", "step", "reason"].includes(k))))) {
      throw new Error('ciParity.skip must be an array of { "step", "reason", optional "job" }');
    }
  } else {
    if (!relative(ciParity.ciFile)) throw new Error("ciParity.ciFile must be a path inside the repository");
    if (!Array.isArray(ciParity.steps) || !ciParity.steps.length || ciParity.steps.some((s) => !s || !text(s.name) || !text(s.run) || (s.cwd !== undefined && !relative(s.cwd)) || !stringMap(s.env) || Object.keys(s).some((k) => !["name", "run", "cwd", "env"].includes(k)))) {
      throw new Error('ciParity.steps must be a non-empty array of { "name", "run", optional "cwd" and "env" }');
    }
    if (!stringMap(ciParity.env)) throw new Error("ciParity.env must map names to strings");
  }
  for (const key of ["excludeFlags", "suiteFlags"]) {
    if (ciParity[key] !== undefined && (!Array.isArray(ciParity[key]) || ciParity[key].some((flag) => typeof flag !== "string" || !/^-{1,2}[A-Za-z]/.test(flag)))) throw new Error(`ciParity.${key} must be an array of option names`);
  }
  if (ciParity.lockFile !== undefined && (!text(ciParity.lockFile) || !path.isAbsolute(ciParity.lockFile))) throw new Error("ciParity.lockFile must be an absolute path");
}

// Gate scheduling keys (gate.mjs). On a gate entry, a runner, `browser` or `ciParity`:
//   resources: names of what the step uses exclusively (steps sharing one never overlap);
//   memoryMb: free memory the step needs before it starts; paths: globs of what can affect it.
const SCHEDULE_KEYS = ["resources", "memoryMb", "paths"];
const wholeNumber = (value, min) => Number.isInteger(value) && value >= min;

function validateScheduleFields(entry, where) {
  if (!entry || typeof entry !== "object") return;
  for (const key of ["resources", "paths"]) {
    if (entry[key] !== undefined && (!Array.isArray(entry[key]) || entry[key].some((item) => !text(item)))) throw new Error(`${where}.${key} must be an array of non-empty strings`);
  }
  if (entry.paths !== undefined && entry.paths.length === 0) throw new Error(`${where}.paths must name at least one glob (omit it to always run the step)`);
  if (entry.memoryMb !== undefined && !wholeNumber(entry.memoryMb, 0)) throw new Error(`${where}.memoryMb must be a whole number of MiB`);
}

// Sharding keys, on gate entries only (gate.mjs shardPlan): `shardable: true` runs the step in
// every shard with AUTOBUILD_SHARD=i/n so it splits its own work; `shardWeight` (rough
// seconds, default 1) balances whole steps across shards.
function validateShardFields(entry, where) {
  if (!entry || typeof entry !== "object") return;
  if (entry.shardable !== undefined && typeof entry.shardable !== "boolean") throw new Error(`${where}.shardable must be true or false`);
  if (entry.shardWeight !== undefined && !wholeNumber(entry.shardWeight, 1)) throw new Error(`${where}.shardWeight must be a whole number of at least 1`);
  if (entry.shardable === true && entry.shardWeight !== undefined) throw new Error(`${where}: shardWeight applies only to a step that is not shardable`);
}

function validateGateSchedule(config) {
  if (!wholeNumber(config.gateConcurrency, 1)) throw new Error("gateConcurrency must be a whole number of at least 1");
  if (!wholeNumber(config.gateMinFreeMb, 0)) throw new Error("gateMinFreeMb must be a whole number of MiB");
  if (!["config", "fastest"].includes(config.gateOrder)) throw new Error('gateOrder must be "config" or "fastest"');
  if (typeof config.gateCache !== "boolean") throw new Error("gateCache must be true or false");
  if (!["hook", "host"].includes(config.claudeGate)) throw new Error('claudeGate must be "hook" or "host"');
  if (config.gateCacheIgnore !== undefined && (!Array.isArray(config.gateCacheIgnore) || config.gateCacheIgnore.some((item) => !text(item)))) throw new Error("gateCacheIgnore must be an array of paths");
  if (config.limits.fullGateEvery != null && !wholeNumber(config.limits.fullGateEvery, 1)) throw new Error("limits.fullGateEvery must be a whole number of at least 1");
  if (!wholeNumber(config.limits.stopHookTimeoutSeconds, 1)) throw new Error("limits.stopHookTimeoutSeconds must be a whole number of seconds");
  const names = new Set();
  (Array.isArray(config.gate) ? config.gate : []).forEach((entry, index) => {
    validateScheduleFields(entry, `gate[${index}]`);
    validateShardFields(entry, `gate[${index}]`);
    // Timings, the cache and "failed last time" are kept per name.
    if (config.gateOrder === "fastest" || config.gateCache || config.gateConcurrency > 1) {
      if (names.has(entry?.name)) throw new Error(`gate has two entries named "${entry.name}"; names must be unique when gateOrder, gateCache or gateConcurrency is set`);
      names.add(entry?.name);
    }
  });
  for (const [kind, runner] of Object.entries(config.runners ?? {})) validateScheduleFields(runner, `runners.${kind}`);
  validateScheduleFields(config.browser, "browser");
  validateScheduleFields(config.ciParity, "ciParity");
}

// ci-optimizer policy (`autobuild ci`, lib/ci/policy.mjs merges it over these defaults). Kept
// inline: config.mjs is copied into scratch installations with a fixed import list.
export const CI_OPTIMIZER_DEFAULTS = Object.freeze({
  enabled: true,
  targets: Object.freeze({ fastSeconds: 240, fullSeconds: 600 }),
  regressionPercent: 25,
  recentRuns: 5,
  baselineRuns: 10,
  historyLimit: 30,
  ratesPerMinute: Object.freeze({}),
  ghBin: "gh",
});

const plainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

function refuseUnknownKeys(value, known, where) {
  const unknown = Object.keys(value).filter((key) => !known.includes(key));
  if (unknown.length) throw new Error(`${where} has unknown keys: ${unknown.join(", ")}`);
}

/** Throws an error naming the key for any invalid `ciOptimizer` value; unknown keys are refused. */
export function validateCiOptimizer(value) {
  if (!plainObject(value)) throw new Error("ciOptimizer must be an object");
  refuseUnknownKeys(value, Object.keys(CI_OPTIMIZER_DEFAULTS), "ciOptimizer");
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") throw new Error("ciOptimizer.enabled must be true or false");
  if (value.targets !== undefined) {
    if (!plainObject(value.targets)) throw new Error("ciOptimizer.targets must be an object");
    refuseUnknownKeys(value.targets, Object.keys(CI_OPTIMIZER_DEFAULTS.targets), "ciOptimizer.targets");
    for (const key of Object.keys(value.targets)) {
      if (!wholeNumber(value.targets[key], 1)) throw new Error(`ciOptimizer.targets.${key} must be a whole number of at least 1`);
    }
  }
  if (value.regressionPercent !== undefined && !(Number.isFinite(value.regressionPercent) && value.regressionPercent > 0)) {
    throw new Error("ciOptimizer.regressionPercent must be a number greater than 0");
  }
  for (const key of ["recentRuns", "baselineRuns"]) {
    if (value[key] !== undefined && !wholeNumber(value[key], 1)) throw new Error(`ciOptimizer.${key} must be a whole number of at least 1`);
  }
  if (value.historyLimit !== undefined && !(wholeNumber(value.historyLimit, 1) && value.historyLimit <= 100)) {
    throw new Error("ciOptimizer.historyLimit must be a whole number from 1 to 100");
  }
  if (value.ratesPerMinute !== undefined && (!plainObject(value.ratesPerMinute)
    || Object.entries(value.ratesPerMinute).some(([label, rate]) => !text(label) || !Number.isFinite(rate) || rate < 0))) {
    throw new Error("ciOptimizer.ratesPerMinute must map runner labels to numbers of at least 0");
  }
  if (value.ghBin !== undefined && (!text(value.ghBin) || /[\x00-\x1f\x7f]/.test(value.ghBin))) {
    throw new Error("ciOptimizer.ghBin must be a non-empty string without control characters");
  }
}

// Run evidence settings: where it goes (dir) and what the commit guard refuses
// (paths: globs of declared evidence; maxFileBytes: any new or changed file).
export const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024;

const nonEmpty = (value) => typeof value === "string" && value.trim() !== "";
function validateEvidenceConfig(evidence = {}) {
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) throw new Error("evidence must be an object");
  const unknown = Object.keys(evidence).filter((key) => !["dir", "paths", "maxFileBytes"].includes(key));
  if (unknown.length) throw new Error(`evidence has unknown keys: ${unknown.join(", ")}`);
  // Inside the project, so the loop's guard treats it like any other project path.
  if (evidence.dir !== undefined && (!nonEmpty(evidence.dir) || path.isAbsolute(evidence.dir) || evidence.dir.split(/[\\/]/).includes(".."))) {
    throw new Error("evidence.dir must be a relative path inside the project (gitignored, not frozen)");
  }
  if (evidence.paths !== undefined && (!Array.isArray(evidence.paths) || evidence.paths.some((glob) => !nonEmpty(glob)))) throw new Error("evidence.paths must be an array of globs");
  if (evidence.maxFileBytes !== undefined && (!Number.isInteger(evidence.maxFileBytes) || evidence.maxFileBytes <= 0)) throw new Error("evidence.maxFileBytes must be a positive integer");
  return { paths: [], maxFileBytes: DEFAULT_MAX_FILE_BYTES, ...evidence };
}

export function statePath(config, ...parts) {
  return path.join(config.root, config.stateDir, ...parts);
}

// The model map lives in core; re-exported so existing imports of this path resolve.
export { codexModel };

// The Codex config of a repository with no autobuild.json (/build-app's slices and final QA, the native hunt):
// autobuild's defaults with the codex block's models (G5.1b, D137). A repository with autobuild.json uses loadConfig.
// Built from the getter-free defaults and `central` alone, so a caller's central config is the only one read.
export function codexProjectlessConfig(root, env = process.env, central = readAgentConfig()) {
  return { ...structuredClone(STATIC_DEFAULTS), maxConcurrentSubagents: central.maxConcurrentSubagents, root, backend: "codex",
    codexBin: env.AUTOBUILD_CODEX_BIN || STATIC_DEFAULTS.codexBin,
    model: central.codex.orchestrator.model, subagentModel: central.codex.subagents.model, probeModel: central.codex.probe.model };
}

// Moved to core (launch-settings.mjs, G8); re-exported so existing imports of this path resolve.
export { resolveManagedModels };

// Only the operator's launch environment may opt out of dollar accounting.
// Never infer billing from a model name or an absent key.
export function applyBilling(config, env = process.env) {
  if (!env.AUTOBUILD_BILLING || env.AUTOBUILD_BILLING === "metered") return;
  if (env.AUTOBUILD_BILLING !== "subscription") throw new Error("AUTOBUILD_BILLING must be metered or subscription");
  if (config.backend !== "claude") return;
  const metered = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"];
  if (metered.some(key => env[key] || config.env.vars?.[key]))
    throw new Error("Subscription mode requires a Claude subscription login without API or cloud overrides");
  if ([...LEGACY_ENV.maxBudgetUsd, ...LEGACY_ENV.totalBudgetUsd].some(key => env[key]))
    throw new Error("Remove dollar budget environment overrides before selecting subscription mode");
  for (const key of ["maxBudgetUsd", "reviewBudgetUsd", "bughuntBudgetUsd", "totalBudgetUsd"]) delete config.limits[key];
}
