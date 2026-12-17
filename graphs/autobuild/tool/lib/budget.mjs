import { setTimeout as sleep } from "node:timers/promises";
import { classifyOutcome, errorResult, parseResetTime, planLimitWait } from "./limits.mjs";

// Exchange only a classification and timestamps, never messages or credentials.
export async function sharedWait(request, limits, probe, hours, verdict) {
  const start = Date.now();
  const deadline = start + hours * 3600000;
  function report(problem) {
    if (!problem) return { action: "check" };
    const auth = problem.kind === "auth";
    const resetAt = !auth && parseResetTime(problem.message);
    const plan = planLimitWait({ resetAt, marginMinutes: limits.limitMarginMinutes, probeEveryMinutes: limits.probeEveryMinutes });
    return { action: "pause", kind: auth ? "auth" : "usage_limit",
      until: Date.now() + plan.waitMs, known: Boolean(resetAt) };
  }
  let next = report(verdict);
  const done = code => ({ retry: !code, code, ms: Date.now() - start });
  for (;;) {
    const state = await request(next);
    if (!state.kind) return done(0);
    if (state.kind === "refused") return done(15);
    const code = state.kind === "auth" ? 10 : 8;
    if (Date.now() >= deadline || state.until > deadline) {
      if (state.probe) await request({ action: "release" });
      return done(code);
    }
    if (state.probe) {
      const result = await probe();
      const error = errorResult(result.result);
      const problem = classifyOutcome({ result: error });
      if (problem.kind === "provider_refusal") {
        await request({ action: "refused" });
        return done(15);
      }
      if (problem.kind === "billing") {
        await request({ action: "release" });
        return done(9);
      }
      if (result.code === 0 && result.result && !error && problem.kind === "normal") {
        next = { action: "clear" };
      } else {
        next = report(["auth", "usage_limit"].includes(problem.kind) ? problem : { kind: state.kind, message: "" });
      }
    } else {
      await sleep(Math.max(50, Math.min(1000, deadline - Date.now(), state.until - Date.now() || 500)));
      next = { action: "check" };
    }
  }
}
