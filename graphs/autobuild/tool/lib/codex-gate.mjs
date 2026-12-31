// Codex cannot use Claude's Stop/PreToolUse hooks. The host validates and commits.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { statePath } from "./config.mjs";
import { readFeatures, readProgress, readBlockers, writeFeatures } from "./features.mjs";
import { frozenChanges, gateLine, gitControlDigest, gitControlChanges, reuseLines, runGate } from "./gate.mjs";
import { git } from "./proc.mjs";
import { cutOff } from "./stop.mjs";

const succeeded = (code, result) => code === 0 && result?.subtype === "success" && !result.is_error;
const head = (config) => git(config, ["rev-parse", "HEAD"]).output.trim();
function commit(config, message, paths = ["."]) {
  const added = git(config, ["add", "--", ...paths]);
  return added.ok && git(config, ["commit", "-q", "-m", message]).ok;
}
function changedFiles(config, base) {
  const diff = git(config, ["diff", "--name-only", base]);
  const added = git(config, ["ls-files", "--others", "--exclude-standard"]);
  if (!diff.ok || !added.ok) throw new Error("Cannot inspect Codex changes");
  return [...new Set(`${diff.output}\n${added.output}`.split("\n").filter(Boolean))];
}
function protectedUnchanged(config, base, featuresBefore, control) {
  const frozen = frozenChanges(config, base);
  return head(config) === base && frozen.ok && frozen.changed.length === 0
    && gitControlChanges(config, control).length === 0
    && readFileSync(path.join(config.root, config.featuresFile), "utf8") === featuresBefore;
}
/** Saves what a failed gate found for the next session. A gate that the stop cut off found nothing. */
function reportFailure(config, summary, requested, log) {
  if (cutOff(requested, summary.steps)) log("Codex host gate: not judged, the stop cut it off");
  else gateFeedback(config, summary, log);
}
function gateFeedback(config, summary, log) {
  const feedback = summary.steps.filter((step) => !step.ok).map((step) => `${step.name}: ${step.tail}`).join("\n");
  writeFileSync(statePath(config, "codex-feedback.txt"), feedback);
  log(`Codex host gate: FAIL (${gateLine(summary)})\n${feedback}`);
}

/** Gates a builder session's work and commits it as passed. After a stop nothing is accepted: the work stays uncommitted. */
export async function finishCodexBuilder(config, { feature, base, docBefore, exitCode, result, log, scope = "full", stopRequested = async () => null }) {
  // The model must never mark another feature passing or commit around the host gate.
  const now = readFeatures(config);
  if (head(config) !== base || JSON.stringify(now) !== JSON.stringify(docBefore)) {
    log("Codex changed HEAD or features.json; stopping before accepting its work");
    return 4;
  }
  if (!succeeded(exitCode, result)) return;
  if (readBlockers(readProgress(config)).has(feature.id)) return; // outer loop records the blocker
  if (await stopRequested()) return;
  const featuresBefore = readFileSync(path.join(config.root, config.featuresFile), "utf8");
  const control = gitControlDigest(config);
  const summary = runGate(config, { featureId: feature.id, baseSha: base, failFast: true, phase: config.deliveryMode === "pr-first" ? "commit" : "full", scope, caller: "codex-host" });
  for (const line of reuseLines(summary)) log(`Codex host gate: ${line}`);
  if (!protectedUnchanged(config, base, featuresBefore, control)) {
    log("Codex gate commands changed protected files or HEAD; work kept for inspection"); return 4;
  }
  const requested = await stopRequested();
  if (!summary.ok) { reportFailure(config, summary, requested, log); return; }
  if (!readProgress(config).split("\n").some((line) => line.startsWith(`## ${feature.id} `))) {
    gateFeedback(config, { steps: [{ name: "progress", ok: false, tail: `Append a ## ${feature.id} — … entry to ${config.progressFile}.` }] }, log);
    return;
  }
  if (requested) return;
  now.features.find((item) => item.id === feature.id).passes = true;
  writeFeatures(config, now);
  if (!commit(config, `feat(${feature.id}): ${feature.title}`)) {
    writeFeatures(config, docBefore);
    log("Codex host commit failed; passes flag restored, work kept");
    return;
  }
  rmSync(statePath(config, "codex-feedback.txt"), { force: true });
  log(summary.phase === "commit"
    ? `Codex commit gate: PASS; committed ${feature.id}; full regressions and broad review remain pending for the PR (${summary.deferred.length} deferred gate entries)`
    : `Codex host gate: PASS (${gateLine(summary)}); committed ${feature.id}`);
  return summary;
}

/** Gates a review session's notes and commits them, or leaves them uncommitted after a stop. */
export async function finishCodexReview(config, { base, exitCode, result, log, stopRequested = async () => null }) {
  const changes = changedFiles(config, base);
  if (head(config) !== base || changes.some((file) => file !== config.progressFile)) {
    throw new Error("Codex review changed files beyond the progress file or changed HEAD; work kept for inspection");
  }
  if (!succeeded(exitCode, result) || !changes.includes(config.progressFile) || (await stopRequested())) return;
  const featuresBefore = readFileSync(path.join(config.root, config.featuresFile), "utf8");
  const control = gitControlDigest(config);
  const gate = runGate(config, { baseSha: base, failFast: true, caller: "codex-review" });
  for (const line of reuseLines(gate)) log(`review gate: ${line}`);
  if (!protectedUnchanged(config, base, featuresBefore, control) || changedFiles(config, base).some((file) => file !== config.progressFile)) {
    throw new Error("Codex review gate changed protected files or implementation files; work kept for inspection");
  }
  const requested = await stopRequested();
  if (!gate.ok) { reportFailure(config, gate, requested, log); return; }
  if (requested) return;
  if (!commit(config, "chore(review): Codex drift and defect review", [config.progressFile])) log("Codex review commit failed");
}
