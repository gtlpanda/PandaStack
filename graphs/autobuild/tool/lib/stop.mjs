// How the loop answers a stop request (SIGTERM, Ctrl-C).
import { deliverSignals } from "./proc.mjs";

const UNWIND_LIMIT_MS = 60_000; // sessions get 30 s to end, and the hunt has to clean up after them

/**
 * One run's stop request. `onSignal` is the handler for SIGINT and SIGTERM. What it does depends on what the loop is at:
 * - Work inside `unwinds()` sees the request itself and returns. The process then ends in the ordinary way, so locks are
 *   given back, files a session changed are still checked, and what a gate found is still saved. The handler only ends the
 *   sessions, and the process if that work has not returned after `limitMs`.
 * - Anything else (a session, a wait) returns only once it is over: the sessions are ended, then the process.
 * A second request changes nothing.
 */
export function stopControl({ log, endSessions, exit, limitMs = UNWIND_LIMIT_MS }) {
  const aborter = new AbortController();
  let requested = null, unwinding = 0, limit;
  const unwinds = async (work) => {
    unwinding += 1;
    try { return await work(); } finally { unwinding -= 1; }
  };
  return {
    onSignal(signal) {
      if (requested) return;
      requested = signal;
      aborter.abort();
      log("interrupted; stopping the running session");
      const ended = endSessions().catch((error) => log(`could not end a session: ${error?.message ?? error}`));
      if (!unwinding) { ended.then(exit); return; }
      limit = setTimeout(() => { log(`the run did not end within ${limitMs / 1000} s after the stop; ending it now`); exit(); }, limitMs);
      limit.unref();
    },
    /** The signal that asked for the stop, or null. */
    get requested() { return requested; },
    /** Aborts at the stop. */
    signal: aborter.signal,
    unwinds,
    /** `requested`, also when the signal came while a gate, a test run or a commit blocked this process. Ask after each. */
    check: () => unwinds(async () => { await deliverSignals(); return requested; }),
    dispose: () => clearTimeout(limit),
  };
}

/**
 * Whether the stop may have failed these steps, and not the work, so they say nothing about it. Ctrl-C reaches the running
 * step too, and some test runners answer it with a plain exit 1, so after one no failure counts. Another stop reaches only
 * the loop, unless a signal ended the step.
 */
export function cutOff(requested, steps) {
  const failed = steps.filter((step) => !step.ok);
  return Boolean(requested) && failed.length > 0 && (requested === "SIGINT" || failed.some((step) => step.endedBySignal));
}
