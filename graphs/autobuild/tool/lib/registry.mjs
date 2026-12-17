// Host-only runs keep their original admission and loop.pid semantics. Their
// registry is observational. Stop is a request to the owner, never kill(pid).
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { SAFE_GIT } from "./proc.mjs";
import { supervise } from "./sandbox.mjs";

const base = path.join(homedir(), ".local/state/pandastack/autobuild");
const host = path.join(base, "host");
function birth(pid) {
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8").split(")").at(-1).trim().split(/\s+/);
      return stat[0] === "Z" ? null : readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() + ":" + stat[19];
    }
    return execFileSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch { return null; }
}
export function branch(root) {
  try { return execFileSync("git", [...SAFE_GIT, "branch", "--show-current"], { cwd: root, encoding: "utf8" }).trim(); }
  catch { return ""; }
}
function discard(file) {
  try { unlinkSync(file); } catch { /* already gone or unavailable */ }
}
export async function observe(config, run) {
  const id = randomUUID().replaceAll("-", "");
  const file = path.join(host, id);
  let timer;
  const options = {};
  try {
    mkdirSync(host, { recursive: true, mode: 0o700 });
    const row = { id, root: config.root, branch: branch(config.root), pid: process.pid, birth: birth(process.pid),
      started: Date.now(), status: "host", feature: null };
    const update = feature => {
      try {
        writeFileSync(file + ".tmp", JSON.stringify({ ...row, feature }), { mode: 0o600 });
        renameSync(file + ".tmp", file);
      } catch { /* registry failure cannot change an existing host run */ }
    };
    update(null);
    options.feature = update;
    timer = setInterval(() => {
      if (existsSync(file + ".stop")) {
        clearInterval(timer);
        process.emit("SIGTERM");
      }
    }, 250);
    timer.unref();
  } catch { /* read-only home */ }
  try { return await run(config, options); }
  finally {
    clearInterval(timer);
    for (const suffix of ["", ".tmp", ".stop"]) discard(file + suffix);
  }
}

export async function registry(id, json) {
  if (id !== undefined && !/^[a-f0-9]{32}$/.test(id)) throw new Error("stop requires a full run ID");
  const rows = [];
  for (const name of existsSync(host) ? readdirSync(host) : []) {
    if (!/^[a-f0-9]{32}$/.test(name)) continue;
    const file = path.join(host, name);
    try {
      const row = JSON.parse(readFileSync(file));
      if (row.id !== name || !row.birth || birth(row.pid) !== row.birth) {
        discard(file);
        discard(file + ".stop");
      } else if (id === name) {
        writeFileSync(file + ".stop", "", { flag: "wx", mode: 0o600 });
        console.log("Stop requested for", id);
        return 0;
      } else rows.push(row);
    } catch { /* exited while listing */ }
  }
  if (process.platform === "linux" && existsSync(path.join(base, "runs.db")))
    return supervise(id ? "stop" : "status", { id, rows, json });
  if (id) throw new Error("No such active run");
  if (json) console.log(JSON.stringify(rows));
  else if (!rows.length) console.log("No running loops.");
  else for (const row of rows) console.log(row.id, row.status, row.root, row.branch, row.feature ?? "-", row.pid, new Date(row.started).toISOString());
  return 0;
}
