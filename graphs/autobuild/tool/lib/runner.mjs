import { monitor } from "./overlap.mjs";
// Executed only as the container's entrypoint. Never dispatch via a project
// environment flag that would let an ordinary host run bypass isolation.
import { request } from "./channel.mjs";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { loadConfig } from "./config.mjs";
import { runLoop } from "./loop.mjs";
import { isolation } from "../../../hunt/skills/bughunt/evidence.mjs";

const [selection, limits, expectedBranch, action] = process.argv.slice(2);
// Restore the same allowlisted selections used for child config reloads.
const launch = JSON.parse(selection);
const config = loadConfig(undefined, { ...process.env, ...launch });
const { backend, deliveryMode } = config;
if (existsSync("/run/autobuild-login")) {
  const codex = backend === "codex";
  const dir = codex ? "/home/build/.codex" : "/home/build/.claude";
  mkdirSync(dir, { mode: 0o700, recursive: true });
  symlinkSync("/run/autobuild-login", dir + (codex ? "/auth.json" : "/.credentials.json"));
}
config.limits = JSON.parse(limits);
if (expectedBranch) config.branch = expectedBranch;
if (process.env.AUTOBUILD_BUGHUNT === "1" && deliveryMode !== "pr-first" && !isolation().pidns) {
  console.error("preflight: nested hunt isolation unavailable in runner");
  process.exit(5);
}
if (action === "doctor") {
  const { diagnose } = await import("./diagnose.mjs");
  process.exit(await diagnose(config));
}
monitor(config);
process.exit(await runLoop(config, { budget: request, feature: id => request({ feature: id }) }));
