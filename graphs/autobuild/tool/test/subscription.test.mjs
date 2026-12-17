import assert from "node:assert/strict";
import { test } from "node:test";
import { applyBilling, loadConfig } from "../lib/config.mjs";
import { sliceArgs } from "../../../build/skills/build-app/driver/session.mjs";
import { project, run } from "../test-fixtures/project.mjs";

const subscription = { AUTOBUILD_BILLING: "subscription" };
test("one operator setting covers every Claude model and role without dropping other limits", () => {
  const root = project(["F-1"], { totalBudgetUsd: 0.001, finalReview: true });
  const config = loadConfig(root, {}, { backend: "claude" });
  const { limits } = config;
  assert.throws(() => applyBilling(config, { ...subscription, ANTHROPIC_API_KEY: "fixture" }), /login/);
  assert.throws(() => applyBilling(config, { ...subscription, TOTAL_BUDGET_USD: "1" }), /dollar/);
  assert.equal(limits.maxBudgetUsd, 50);
  const env = { ...subscription };
  for (const key of Object.keys(process.env)) if (/^(ANTHROPIC_|CLAUDE_CODE_USE_|(AUTOBUILD_)?(MAX|TOTAL)_BUDGET_USD)/.test(key)) env[key] = "";
  const result = run(root, [{ build: "F-1" }, { review: true }], env);
  assert.equal(result.code, 0, result.out);
  assert.match(result.loopLog, /subscription mode/);
  assert.equal(result.calls.length, 2);
  for (const call of result.calls) {
    assert.ok(call.args.includes("--max-turns"));
    assert.ok(!call.args.includes("--max-budget-usd"));
  }
  applyBilling(config, subscription);
  assert.equal(limits.bughuntTimeoutMinutes, 360);
  for (const model of ["opus", "sonnet", "haiku"]) {
    const args = sliceArgs({ model, prompt: "Review", settingsFile: "settings.json", maxBudgetUsd: limits.bughuntBudgetUsd });
    assert.ok(!args.includes("--max-budget-usd"));
  }
});
