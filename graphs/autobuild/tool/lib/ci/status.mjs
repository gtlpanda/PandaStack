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

const isText = (value) => typeof value === "string" && value !== "";
const isCount = (value) => Number.isSafeInteger(value) && value > 0;
const GITHUB_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/** startedAt in epoch milliseconds when it is exactly GitHub's form of a real instant, else null. */
function startOf(attempt) {
  if (typeof attempt.startedAt !== "string" || !GITHUB_TIME.test(attempt.startedAt)) return null;
  const ms = Date.parse(attempt.startedAt);
  // Date.parse rolls impossible dates forward (02-30 becomes 03-02); a real one prints back unchanged.
  return Number.isFinite(ms) && new Date(ms).toISOString() === attempt.startedAt.replace("Z", ".000Z") ? ms : null;
}

/** The run identity, provider and runId, when both are valid; else null (an attempt that proves nothing). */
const runOf = (attempt) => (isText(attempt.provider) && isCount(attempt.runId) ? JSON.stringify([attempt.provider, attempt.runId]) : null);

/** Each run's `{ first, last }` start over all its attempts, or null when any of them has no valid start. */
function runSpans(attempts) {
  const spans = new Map();
  for (const attempt of attempts) {
    const run = runOf(attempt);
    if (run === null) continue;
    const start = startOf(attempt);
    const span = spans.has(run) ? spans.get(run) : { first: start, last: start };
    spans.set(run, start === null || span === null ? null : { first: Math.min(span.first, start), last: Math.max(span.last, start) });
  }
  return spans;
}

/**
 * Whether `later` provably supersedes `earlier`: the same valid provider and either the same run with
 * a strictly higher valid attempt (and no conflicting path), or another run of the same nonempty
 * workflowPath that started after the other ended: every attempt of both runs has a valid start and
 * the later run's earliest is after the earlier run's latest. Anything missing, malformed or tied proves nothing.
 */
function supersedes(later, earlier, spans) {
  const laterRun = runOf(later);
  const earlierRun = runOf(earlier);
  if (laterRun === null || earlierRun === null || later.provider !== earlier.provider) return false;
  if (laterRun === earlierRun) {
    const conflict = isText(later.workflowPath) && isText(earlier.workflowPath) && later.workflowPath !== earlier.workflowPath;
    return !conflict && isCount(later.attempt) && isCount(earlier.attempt) && later.attempt > earlier.attempt;
  }
  const laterSpan = spans.get(laterRun);
  const earlierSpan = spans.get(earlierRun);
  return isText(later.workflowPath) && later.workflowPath === earlier.workflowPath && laterSpan != null && earlierSpan != null && laterSpan.first > earlierSpan.last;
}

/**
 * Among the attempts for `head` that no other one provably supersedes: the newest failure, else the
 * newest that did not pass, else the newest; projected to the contract's fields, or null when there
 * is none. Success is reported only when every non-passing attempt has been proved superseded.
 */
function ciResult(attempts, head) {
  if (typeof head !== "string") return null;
  const atHead = attempts.filter((attempt) => attempt?.headSha === head);
  const spans = runSpans(atHead);
  const current = atHead.filter((earlier) => !atHead.some((later) => supersedes(later, earlier, spans))).sort(newestFirst);
  const chosen = current.find((a) => a.conclusion === "failure") ?? current.find((a) => !PASSING.has(a.conclusion)) ?? current[0];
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
