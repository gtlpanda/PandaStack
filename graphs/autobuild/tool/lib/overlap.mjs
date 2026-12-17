// Only the runner reads its own repository. Peer IDs, common commits and
// literal relative filenames cross the socket, never objects or file contents.
import { execFile } from "node:child_process";
import { constants, existsSync, openSync, fstatSync, closeSync, readFileSync, writeFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { SAFE_GIT } from "./proc.mjs";
import { request } from "./channel.mjs";

const git = async (root, ...args) => (await promisify(execFile)("git", [...SAFE_GIT, ...args],
  { cwd: root, timeout: 3000, maxBuffer: 4 * 1024 * 1024 })).stdout;
const paths = output => output.split("\0").filter(Boolean);
const covers = (entries, file) => entries?.some(dir => file === dir || file.startsWith(dir + "/"));
const frozen = (config, file) => covers(config.frozen, file) && !covers(config.writable, file);

function append(root, relative, lines, create) {
  if (!lines.length) return;
  const file = path.resolve(root, relative);
  if (!file.startsWith(root + "/") || realpathSync(path.dirname(file)) !== path.dirname(file)) return;
  const fd = openSync(file, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW |
    constants.O_NONBLOCK | (create ? constants.O_CREAT : 0), 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) return;
    const before = readFileSync(fd, "utf8");
    const fresh = lines.filter(line => !before.includes(line));
    if (fresh.length) writeFileSync(fd, "\n" + fresh.join("\n") + "\n");
  } finally { closeSync(fd); }
}

export async function overlap(config, includeProgress = false) {
  if (!config.services?.length || !existsSync("/run/autobuild.sock")) return;
  try {
    const root = config.root;
    const history = (await git(root, "rev-list", "--topo-order", "--max-count=8192", "HEAD")).trim().split("\n");
    const { id, bases } = await request({ history });
    const changes = {};
    for (const base of new Set(bases)) {
      if (!history.includes(base)) continue;
      const files = [...paths(await git(root, "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "-z", "--name-only", base, "--")),
        ...paths(await git(root, "ls-files", "--others", "--exclude-standard", "-z"))];
      changes[base] = Object.fromEntries(files.map(file => [file, Boolean(frozen(config, file))]));
    }
    const { warnings } = await request({ changes });
    const lines = warnings.map(({ peer, file, protectedPath }) =>
      `- Merge overlap with ${peer} (${protectedPath ? "frozen" : "shared"}) ${JSON.stringify(file)}`);
    append(root, path.join(config.stateDir, "progress-" + id + ".md"), lines, true);
    // Integrate only during ordinary feature edits, before the owning commit.
    // Never dirty a verified tree, change a frozen input or create a commit.
    if (includeProgress && !frozen(config, config.progressFile) && config.progressFile !== config.featuresFile &&
        paths(await git(root, "ls-files", "-z", "--", config.progressFile)).includes(config.progressFile))
      append(root, config.progressFile, lines, false);
  } catch { /* advisory only */ }
}

export function monitor(config) {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try { await overlap(config); } finally { busy = false; }
  };
  void tick();
  setInterval(tick, 3000).unref();
}
