import assert from "node:assert/strict";
import { test } from "node:test";
import { buildEnv } from "../lib/proc.mjs";

const AUTH = {
  CLAUDE_CODE_OAUTH_TOKEN: "token",
  CLAUDE_CODE_USE_BEDROCK: "1",
  CLAUDE_CODE_USE_VERTEX: "1",
};
const IDENTITY = { CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDE_PID: "9", CLAUDE_EFFORT: "high" };
// An hcom-launched parent's env: a worker running `hcom` with it would act as the parent.
const HCOM = { HCOM_INSTANCE_NAME: "muzi", HCOM_PROCESS_ID: "p", HCOM_AUTO_APPROVE: "1", HCOM_DIR: "/h/.hcom" };

// buildEnv reads process.env; set the given variables for one call, then restore them.
function withParentEnv(vars, fn) {
  const saved = { ...process.env };
  Object.assign(process.env, vars);
  try {
    return fn();
  } finally {
    for (const key of Object.keys(vars)) {
      if (key in saved) process.env[key] = saved[key];
      else delete process.env[key];
    }
  }
}

test("buildEnv keeps auth and provider variables and drops session identity", () => {
  const env = withParentEnv({ ...AUTH, ...IDENTITY }, () => buildEnv({ env: {} }));
  for (const [key, value] of Object.entries(AUTH)) {
    assert.equal(env[key], value, `BUGHUNT-F10 buildEnv stripped ${key}, so an unattended claude -p has no credentials`);
  }
  for (const key of Object.keys(IDENTITY)) {
    assert.equal(env[key], undefined, `BUGHUNT-F10 buildEnv should still drop ${key}`);
  }
});

test("buildEnv drops the parent's hcom env, and keeps an HCOM_ variable the project configured", () => {
  const env = withParentEnv(HCOM, () => buildEnv({ env: {} }));
  for (const key of Object.keys(HCOM)) {
    assert.equal(env[key], undefined, `buildEnv passed the parent's ${key} to a worker, which would act as the parent in hcom`);
  }
  const configured = withParentEnv(HCOM, () => buildEnv({ env: { vars: { HCOM_TAG: "worker" } } }));
  assert.equal(configured.HCOM_TAG, "worker", "an HCOM_ variable set in autobuild.json env.vars must reach the worker");
});
