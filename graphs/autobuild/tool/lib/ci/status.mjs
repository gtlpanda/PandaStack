// Validation status for HEAD (spec/contracts/ci-optimizer-co-11.md): whether the stored local fast
// and full validations are still current, the stored CI result for HEAD, and what to do next. Pure:
// the caller reads validation.json and the stored history; nothing here touches disk, git or gh.
// `advice` never claims merge readiness; the repository's required CI check decides merges.

import { isPlainObject, newestFirst } from "./history.mjs";
import { TIERS } from "./validate.mjs";

/** A stored tier record the status can use: an object with a boolean `ok`; anything else counts as absent. */
const usableRecord = (record) => isPlainObject(record) && typeof record.ok === "boolean";

/**
 * `{ ok, at, current, staleReason }` for one stored tier record, or null when there is none.
 * Current only for the same head, recorded on a clean tree, with the tree clean now. A null head
 * (no commits) is never current.
 */
function localEntry(record, head, dirty) {
  if (!usableRecord(record)) return null;
  const sameHead = typeof head === "string" && record.head === head;
  const current = sameHead && record.dirty === false && dirty === false;
  let staleReason = null;
  if (!current) staleReason = sameHead ? "uncommitted-changes" : "head-changed";
  return { ok: record.ok, at: record.at ?? null, current, staleReason };
}

/** Conclusions that never block on their own: GitHub counts a skipped or neutral check as passing. */
const PASSING = new Set(["success", "skipped", "neutral"]);

/** The attempt number when it is an integer, else -1: an unnumbered attempt never outranks a numbered one. */
const attemptRank = (attempt) => (Number.isInteger(attempt.attempt) ? attempt.attempt : -1);

/** Within one run: the highest attempt number first (times can be missing or skewed), then newestFirst. */
const latestAttemptFirst = (x, y) => attemptRank(y) - attemptRank(x) || newestFirst(x, y);

/** The first nonempty string `field` among `attempts`, or null. */
const firstNonEmpty = (attempts, field) => attempts.map((a) => a[field]).find((v) => typeof v === "string" && v !== "") ?? null;

/** The runs of `attempts` (attempts sharing an integer runId), each latest attempt first; without a runId an attempt is its own run. */
function runsOf(attempts) {
  const byRunId = new Map();
  const runs = [];
  for (const attempt of attempts) {
    if (!Number.isInteger(attempt.runId)) {
      runs.push([attempt]);
      continue;
    }
    if (!byRunId.has(attempt.runId)) {
      byRunId.set(attempt.runId, []);
      runs.push(byRunId.get(attempt.runId));
    }
    byRunId.get(attempt.runId).push(attempt);
  }
  return runs.map((run) => run.sort(latestAttemptFirst));
}

/**
 * A run's workflow identity, shared by all its attempts: the first nonempty path among them (latest
 * first), else the first nonempty name, else its runId; each kind keyed apart. A run with none of
 * these is a workflow of its own (a fresh Symbol), so it never supersedes or hides another.
 */
function workflowKey(run) {
  const path = firstNonEmpty(run, "workflowPath");
  if (path !== null) return `path:${path}`;
  const name = firstNonEmpty(run, "workflow");
  if (name !== null) return `name:${name}`;
  return Number.isInteger(run[0].runId) ? `run:${run[0].runId}` : Symbol("unidentified run");
}

/** The latest attempt of each workflow whose headSha is `head`, newest first (newestFirst order). */
function latestPerWorkflow(attempts, head) {
  const runs = runsOf(attempts.filter((attempt) => attempt?.headSha === head)).sort((x, y) => newestFirst(x[0], y[0]));
  const seen = new Set();
  const latest = [];
  for (const run of runs) {
    const key = workflowKey(run);
    if (seen.has(key)) continue;
    seen.add(key);
    latest.push(run[0]);
  }
  return latest;
}

/**
 * Among the latest attempt of each workflow for `head`: the newest failure, else the newest that did
 * not pass, else the newest; projected to the contract's fields, or null when there is none. A newer
 * attempt of one workflow supersedes its older ones, never another workflow's.
 */
function ciResult(attempts, head) {
  if (typeof head !== "string") return null;
  const latest = latestPerWorkflow(attempts, head);
  const chosen = latest.find((a) => a.conclusion === "failure") ?? latest.find((a) => !PASSING.has(a.conclusion)) ?? latest[0];
  if (!chosen) return null;
  const { workflow, conclusion, runId, attempt, startedAt } = chosen;
  return { workflow, conclusion, runId, attempt, startedAt };
}

/** The first matching rule of the contract's five, in order. */
function adviceFor(local, ci) {
  const current = [local.fast, local.full].filter((entry) => entry?.current === true);
  if (current.some((entry) => entry.ok === false) || ci?.conclusion === "failure") return "fix-failure";
  if (ci?.conclusion === "success") return "none";
  if (local.full?.current === true && local.full.ok === true) return "wait-for-ci";
  if (local.fast?.current === true && local.fast.ok === true) return "run-full";
  return "run-fast";
}

/**
 * `{ head, local: { fast, full }, ci, notes, advice }` for `head`. `validation` is the stored
 * validation.json document (or null), `attempts` the stored history's attempts. `dirty` is whether
 * the work tree has uncommitted changes now. The contract's `root` is accepted and not needed.
 * Inputs are never mutated.
 */
export function validationStatus({ head, dirty, validation, attempts }) {
  const stored = isPlainObject(validation) ? validation : {};
  const local = Object.fromEntries(TIERS.map((tier) => [tier, localEntry(stored[tier], head, dirty)]));
  const list = Array.isArray(attempts) ? attempts : [];
  const ci = ciResult(list, head);
  const notes = [];
  if (ci === null) notes.push("NO_CI_RESULT_FOR_HEAD");
  if (list.length === 0) notes.push("NO_HISTORY");
  return { head, local, ci, notes, advice: adviceFor(local, ci) };
}
