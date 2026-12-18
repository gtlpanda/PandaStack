// The CLI remains the caller's PID. A separate supervisor owns the pod even
// when the caller is killed. Only selected launch settings cross the boundary.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { huntEnabled } from "./bughunt.mjs";
import { sessionConfigEnv } from "./proc.mjs";

const supervisor = path.join(import.meta.dirname, "supervisor.py");
const state = path.join(homedir(), ".local/state/pandastack/autobuild");
export function supervise(action, request = {}) {
  return new Promise((resolve) => {
    const child = spawn("python3", ["-I", supervisor, action, String(process.pid)], {
      stdio: ["pipe", "inherit", "inherit"],
    });
    // Keep the supervisor alive long enough to reap on SIGKILL of this CLI.
    const stop = () => child.kill("SIGTERM");
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(request));
    child.on("error", () => console.error("autobuild supervisor requires Python 3"));
    child.on("close", (code) => {
      process.off("SIGTERM", stop);
      process.off("SIGINT", stop);
      resolve(code >= 0 && code !== null ? code : 5);
    });
  });
}
export async function reap() {
  if (process.platform === "linux" && existsSync(path.join(state, "runs.db"))) await supervise("reap");
}
export function sandbox(config, args, branch, doctor) {
  if (args.includes("--wait") && args.includes("--no-wait")) throw new Error("Choose --wait or --no-wait");
  if (process.platform !== "linux" || !Array.isArray(config.services)) {
    console.error(process.platform === "linux"
      ? "services must be an array"
      : "the sandbox (doctor --peer) needs Linux or WSL2 with rootless Podman; on this OS `autobuild run` starts services on the host");
    return 5;
  }
  return supervise("run", {
    doctor, branch, wait: !args.includes("--no-wait"), root: config.root, launch: sessionConfigEnv(config),
    limits: config.limits, expectedBranch: config.branch, hunt: huntEnabled(config),
    services: config.services, sandbox: config.sandbox ?? {},
  });
}
