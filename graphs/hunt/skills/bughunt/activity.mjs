import { spawnSync } from 'node:child_process';
import { closeSync, constants, lstatSync, openSync, readdirSync, readlinkSync, readSync, realpathSync, statfsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { catalogPathContains as contains, createRunStore } from '../../../autobuild/tool/activity-sources.mjs';
import { CONFIG_FILE, DEFAULTS, resolveManagedConfig, statePath } from '../../../autobuild/tool/lib/config.mjs';
import { SAFE_GIT } from '../../../autobuild/tool/lib/proc.mjs';
import { assertNativeData, readNativeArtifact } from './native-status.mjs';
import { inspectHuntTree } from './tree-proof.mjs';
const check = ok => { if (!ok) throw new Error(); };
const canonical = path => isAbsolute(path) && resolve(path) === path && !/[\0\r\n]/.test(path);
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const gitEnv = () => ({ PATH: process.env.PATH, TMPDIR: '/tmp', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_ALLOW_PROTOCOL: '' });
function capture(program, args, input) {
  const result = spawnSync(program, args, { env: gitEnv(), input, timeout: 3000, maxBuffer: 4 << 20 });
  check(!result.error && result.status === 0 && !result.stderr.length); return decoder.decode(result.stdout);
}
const git = (root, ...args) => capture('git', ['-C', root, ...SAFE_GIT, ...args]);
function entry(path) {
  check(canonical(path));
  return path === '/' || folder(dirname(path)) ? lstatIfPresent(path) : null;
}
function folder(path) {
  const stat = entry(path); check(!stat || stat.isDirectory()); return Boolean(stat);
}
function names(path) {
  const list = folder(path) ? readdirSync(path) : []; check(list.length <= 8192); return list;
}
function metadata(root) {
  const marker = entry(join(root, '.git')); check(marker?.isDirectory() || marker?.isFile());
  const [top, common, admin, end, extra] = git(root, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--absolute-git-dir').split('\n');
  check(top === root && end === '' && extra === undefined && folder(common) && folder(admin)); return { common, admin };
}
function binding(repo, candidate) {
  assertNativeData(candidate); const state = dirname(candidate.path), fresh = inspectHuntTree(repo, basename(state));
  check(fresh.status === 'CANDIDATE' && isDeepStrictEqual(fresh, candidate));
  const { common, admin } = metadata(repo), listing = git(repo, 'worktree', 'list', '--porcelain', '-z');
  check(listing.endsWith('\0\0') && state === join(common, 'bughunt', basename(state)));
  const rows = listing.slice(0, -2).split('\0\0'), roots = new Map();
  for (const row of rows) {
    check(row.startsWith('worktree ')); const root = row.split('\0', 1)[0].slice(9);
    if (root === candidate.path) check(row === 'worktree ' + root + '\0HEAD ' + candidate.head + '\0detached');
    if (/\0prunable(?: |$)/.test(row) && root !== repo && root !== candidate.path && !entry(join(root, '.git'))) {
      // The checkout vanished, but its private metadata can still hold a lock or run.
      const parent = join(common, 'worktrees');
      const admins = names(parent).map(name => join(parent, name)).filter(dir =>
        folder(dir) && decoder.decode(readNativeArtifact(dir, 'gitdir', 8192)) === join(root, '.git') + '\n');
      check(admins.length === 1); roots.set(root, admins[0]); continue;
    }
    const checkout = metadata(root);
    check(checkout.common === common && (checkout.admin === common || dirname(checkout.admin) === join(common, 'worktrees')
      && decoder.decode(readNativeArtifact(checkout.admin, 'gitdir', 8192)) === join(root, '.git') + '\n'));
    roots.set(root, checkout.admin);
  }
  check(rows.length === roots.size && roots.size === new Set(roots.values()).size && roots.get(repo) === admin && roots.get(candidate.path) === candidate.adminDir);
  return { common, roots, protectedPaths: [candidate.path, state, candidate.adminDir] };
}
export function huntLocks(common) {
  const file = join(common, 'native-hunt.lock'), hunts = join(common, 'bughunt');
  if (entry(file)) return [file];
  // A plain file holds no lock. Anything else that is not a readable folder, such as a link, throws in entry().
  return names(hunts).filter(key => !lstatIfPresent(join(hunts, key))?.isFile()).map(key => join(hunts, key, 'native.lock')).filter(entry);
}
function localMarkers({ common, roots }) {
  for (const admin of new Set([common, ...roots.values()])) {
    const build = join(admin, 'harness-build');
    if (entry(join(admin, 'harness-dev/scope-active')) || names(build).some(app => ['driver.pid', 'session.pid'].some(name => entry(join(build, app, name))))) return 'local-marker';
  }
  for (const root of roots.keys()) {
    if (entry(join(root, DEFAULTS.stateDir, 'loop.pid'))) return 'local-marker';
    for (let dir = root; ; dir = dirname(dir)) {
      if (!entry(join(dir, CONFIG_FILE))) { if (dir === '/') break; continue; }
      const project = JSON.parse(decoder.decode(readNativeArtifact(dir, CONFIG_FILE, 1 << 20)));
      check(project && typeof project === 'object' && !Array.isArray(project));
      const config = resolveManagedConfig({ project, root: dir });
      check(typeof config.stateDir === 'string' && config.stateDir.length);
      if (entry(resolve(statePath(config, 'loop.pid')))) return 'local-marker';
      if (config.ciParity?.lockFile) { try { if (entry(resolve(config.ciParity.lockFile))) return 'flock-uncertain'; } catch { return 'flock-uncertain'; } }
      break;
    }
  }
}
function procText(path, limit = 1 << 20) {
  const bytes = Buffer.alloc(limit + 1), fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    let used = 0, size;
    while (used <= limit && (size = readSync(fd, bytes, used, bytes.length - used, null))) used += size;
    check(used <= limit); return decoder.decode(bytes.subarray(0, used));
  } finally { closeSync(fd); }
}
function birth(pid, kernel = false) {
  check(process.platform === 'linux' && Number.isSafeInteger(pid) && pid > 0);
  const stat = procText(`/proc/${pid}/stat`, 8192), fields = stat.slice(stat.lastIndexOf(')') + 2).trimEnd().split(/\s+/);
  const boot = procText('/proc/sys/kernel/random/boot_id', 64).trim();
  // Field 9 is flags. An empty cmdline alone does not identify a kernel thread.
  if (kernel) check(/^\d+$/.test(fields[6]) && (Number(fields[6]) & 0x00200000)); // PF_KTHREAD
  check(stat.startsWith(pid + ' (') && stat.endsWith('\n') && /^[RSDTtPIKW]$/.test(fields[0]) && /^\d+$/.test(fields[19]) && /^[\da-f-]{36}$/.test(boot)); return boot + ':' + fields[19];
}
const registryId = /^[a-f0-9]{32}$/;
function hostActive(base, matches) {
  const dir = join(base, 'host');
  return names(dir).some(name => {
    check(registryId.test(name)); const row = JSON.parse(decoder.decode(readNativeArtifact(dir, name, 65536)));
    check(row.id === name && row.status === 'host' && typeof row.branch === 'string'
      && (row.feature === null || typeof row.feature === 'string') && Number.isSafeInteger(row.started)
      && folder(row.root) && birth(row.pid) === row.birth); return matches(row.root);
  });
}
const sidecars = ['runs.db-wal', 'runs.db-shm', 'runs.db-journal'];
function supervisorActive(base, matches) {
  const clear = () => check(!sidecars.some(name => entry(join(base, name))));
  clear(); const bytes = readNativeArtifact(base, 'runs.db', 16 << 20, { absent: true });
  if (!bytes) return false;
  check(bytes[18] === 1 && bytes[19] === 1); // Reject WAL images before opening the in-memory reader.
  const sql = 'import json,sqlite3,sys\nd=sqlite3.connect(":memory:")\nif not hasattr(d,"deserialize"): print("null"); sys.exit(0)\nd.deserialize(sys.stdin.buffer.read())\nd.execute("PRAGMA trusted_schema=OFF")\nd.execute("PRAGMA query_only=ON")\nd.row_factory=sqlite3.Row\ntables={"runs":"id,root,supervisor,birth","loops":"id,status","paths":"id,base,name,frozen","reservations":"id,gib","members":"id,account","budgets":"account,kind"}\nassert set(tables)<=set(r[0] for r in d.execute("SELECT name FROM sqlite_master WHERE type=\'table\'"))\nprint(json.dumps({t:[dict(r) for r in d.execute("SELECT "+tables[t]+" FROM "+t)] for t in tables}))';
  const data = JSON.parse(capture('python3', ['-I', '-c', sql], bytes));
  if (data === null) return 'supervisor-no-deserialize';
  clear(); check(bytes.equals(readNativeArtifact(base, 'runs.db', 16 << 20)));
  const roots = new Map(data.runs.map(row => {
    check(registryId.test(row.id) && folder(row.root) && birth(row.supervisor) === row.birth); return [row.id, row.root];
  }));
  check(roots.size === data.runs.length && data.members.every(row => /^[a-f0-9]{64}$/.test(row.account)) && data.budgets.every(row => /^[a-f0-9]{64}$/.test(row.account) && ['auth', 'usage_limit', 'refused'].includes(row.kind)));
  check([...data.loops, ...data.reservations, ...data.members].every(row => roots.has(row.id)) && data.reservations.every(row => Number.isSafeInteger(row.gib) && row.gib > 0));
  check(data.loops.every(row => ['queued', 'running'].includes(row.status)) && data.loops.length === roots.size && new Set(data.loops.map(row => row.id)).size === roots.size);
  const paths = data.paths.map(({ id, name, base, frozen }) => {
    check(roots.has(id) && /^[0-9a-f]{40,64}$/.test(base) && [0, 1].includes(frozen) && typeof name === 'string' && name && !isAbsolute(name) && !name.split('/').includes('..')); return alias(join(roots.get(id), name));
  });
  return [...roots.values(), ...paths].some(matches);
}
const runId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/, instant = at => at.slice(0, -1).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
function storeActivity(roots, matches) {
  const all = new Map(); let orphan = false, duplicate = false;
  const files = dir => names(dir).map(name => {
    const id = name.slice(0, -5), stat = entry(join(dir, name)); check(name.endsWith('.json') && runId.test(id) && stat?.isFile() && stat.nlink === 1 && stat.size <= (1 << 20)); return id;
  });
  for (const root of new Set(roots)) {
    if (!folder(root)) continue; check(names(root).every(name => name === 'runs' || name === 'events'));
    const ids = files(join(root, 'runs')), eventRoot = join(root, 'events'), store = createRunStore(root), runs = store.listRuns();
    check(ids.length === runs.length && runs.every(run => ids.includes(run.id)));
    const inventories = new Map(names(eventRoot).map(id => {
      check(runId.test(id)); orphan ||= !ids.includes(id); return [id, files(join(eventRoot, id))];
    }));
    for (const run of runs) {
      const events = store.readEvents(run.id), inventory = inventories.get(run.id) ?? [];
      check(events.length === inventory.length && events.every(event => inventory.includes(event.id)));
      duplicate ||= all.has(run.id); all.set(run.id, { run, events });
    }
  }
  if (orphan) return 'run-store-orphan-events'; check(!duplicate);
  function relevant(run, seen = new Set()) {
    check(!seen.has(run.id)); seen.add(run.id);
    const parent = all.get(run.parentRunId); check(run.parentRunId === null || parent);
    return (parent && relevant(parent.run, seen)) || matches(alias(run.repo)) || matches(alias(run.runnerRoot));
  }
  for (const { run, events } of all.values()) if (relevant(run)) {
    const start = events.find(event => event.type === 'started'), end = events.find(event => event.type !== 'started');
    if (events.length !== 2 || !start || !end || instant(run.startedAt) > instant(start.at) || instant(start.at) > instant(end.at)) return 'run-active';
  }
}
function alias(path) {
  check(canonical(path));
  try { return realpathSync(path); }
  catch (error) { if (error.code !== 'ENOENT' || lstatIfPresent(path)) throw error; return join(alias(dirname(path)), basename(path)); }
}
function lstatIfPresent(path) { try { return lstatSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
function gcEntrypoint(path, cwd) {
  if (basename(path) === 'pandastack.mjs') return true;
  if (!cwd && !isAbsolute(path)) return false;
  try { return basename(realpathSync.native(resolve(cwd ?? '/', path))) === 'pandastack.mjs'; }
  catch { return false; }
}
const huntCommand = /(?:^|[\/\s'"])(?:bughunt|hunt|autobuild|intake\.mjs|native-(?:cli|runner|status)\.mjs|review-status\.mjs|gate\.mjs|(?:land|findings|evidence)(?:\.mjs)?)(?:$|[\s'"])/;
function privatePath(path) {
  for (; path !== '/'; path = dirname(path)) {
    const stat = lstatSync(path);
    if (stat.isDirectory() && stat.uid === process.geteuid() && !(stat.mode & 0o077)) return true;
  }
  return false;
}
function processCwd(path, protectedPaths) {
  try { return decoder.decode(readlinkSync(join(path, 'cwd'), { encoding: 'buffer' })); }
  catch (error) {
    check(['EACCES', 'EPERM'].includes(error.code));
    // Use all four credentials, not proc directory ownership (non-dumpable tasks).
    const uids = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)$/m.exec(procText(join(path, 'status')));
    check(uids && uids.slice(1).every(uid => ![process.getuid(), process.geteuid()].includes(Number(uid))));
    check(protectedPaths.every(privatePath));
    return null;
  }
}
function processActive(protectedPaths) {
  check(process.platform === 'linux' && statfsSync('/proc').type === 0x9fa0);
  const mountinfo = procText('/proc/self/mountinfo'), mounts = mountinfo.split('\n').filter(row => row.split(' ')[4] === '/proc');
  check(mountinfo.endsWith('\n') && mounts.length === 1 && mounts[0].split(' ')[3] === '/' && / - proc \S+ /.test(mounts[0]) && !/hidepid=(?!0(?:[, ]|$))|subset=/.test(mounts[0]));
  const inventory = () => names('/proc').filter(name => /^\d+$/.test(name)).sort();
  const pids = inventory(), touches = path => protectedPaths.some(root => contains(root, path));
  check(pids.includes(String(process.pid)));
  for (const pid of pids) {
    const first = birth(+pid), path = `/proc/${pid}`, argv = procText(join(path, 'cmdline'));
    if (!argv) { check(first === birth(+pid, true)); continue; }
    let cwd = processCwd(path, protectedPaths);
    check(argv.endsWith('\0') && argv[0] !== '\0' && first === birth(+pid));
    if (cwd && touches(cwd)) return true;
    if (cwd !== null && !folder(cwd)) {
      check(cwd.endsWith(' (deleted)') && !entry(cwd));
      cwd = null; // No live base for relative paths. Still inspect absolute arguments and commands.
    }
    const args = argv.slice(0, -1).split('\0'), commands = [];
    const gc = +pid === process.pid ? args.findIndex((arg, i) =>
      arg === 'gc' && i > 0 && gcEntrypoint(args[i - 1], cwd)) : -1;
    for (const [i, arg] of args.entries()) {
      // A path option on this report is not a command. Still check the path and its aliases.
      const option = gc >= 0 && i > gc && ['--repo', '--clones-root'].includes(args[i - 1]);
      if (!option) commands.push(arg);
      const value = arg.replace(/^--?[^=]+=/, ''); if (!value) continue;
      if (!cwd && !isAbsolute(value)) continue;
      const literal = resolve(cwd ?? '/', value);
      if (touches(literal)) return true;
      if (/[\r\n]/.test(value)) continue;
      try {
        const resolved = value.split('/').includes('..') ? realpathSync.native(isAbsolute(value) ? value : cwd + '/' + value) : alias(literal);
        if (touches(resolved)) return true;
        if (!option) commands.push(resolved);
      } catch (error) {
        if (!['ENOENT', 'ENAMETOOLONG', 'ENOTDIR', 'ELOOP'].includes(error.code)) throw error;
      }
    }
    if (commands.some(arg => huntCommand.test(arg) || /(?:^|[\/\s'"])cli\.mjs['"]?\s+(?:status|next)(?:$|\s)/.test(arg) || /(?:^|\/)cli\.mjs$/.test(arg) && args.some(word => ['status', 'next'].includes(word)))) return true;
  }
  check(isDeepStrictEqual(pids, inventory())); return false;
}
export function inspectHuntActivity(repo, candidate) {
  let reason = 'binding-unavailable';
  try {
    const evidence = binding(repo, candidate), { common, roots, protectedPaths } = evidence;
    const matches = path => [repo, ...protectedPaths].some(root => contains(root, path) || contains(path, root));
    reason = 'hunt-lock'; if (huntLocks(common).length) return { status: 'KEEP', reason };
    reason = 'local-unavailable'; const local = localMarkers(evidence); if (local) return { status: 'KEEP', reason: local };
    reason = 'host-registry'; const base = join(homedir(), '.local/state/pandastack/autobuild'); if (hostActive(base, matches)) return { status: 'KEEP', reason };
    reason = 'supervisor-unavailable'; const supervisor = supervisorActive(base, matches);
    if (supervisor) return { status: 'KEEP', reason: supervisor === true ? 'supervisor-active' : supervisor };
    reason = 'run-store-unavailable'; const stores = [...roots.values()].map(admin => join(admin, 'pandastack-runs')), override = process.env.PANDASTACK_RUNS_DIR;
    if (override !== undefined) { check(override && folder(resolve(override))); stores.push(resolve(override)); }
    const store = storeActivity(stores, matches); if (store) return { status: 'KEEP', reason: store };
    reason = 'process-visibility'; if (processActive(protectedPaths)) return { status: 'KEEP', reason: 'process-active' };
    return { status: 'IDLE' };
  } catch { return { status: 'KEEP', reason }; }
}

const QUIET_MS = 24 * 60 * 60 * 1000;
// Change times also move on renames and mode changes. Links are never followed. A folder that its owner can neither list nor enter,
// as a step can leave one, counts with its own time: to open a file in it its mode must change first, and so that time.
// So does one that lies deeper than a path can be long, where a hunt keeps no record.
function newestChange(path) {
  const stat = lstatSync(path); let newest = stat.ctimeMs;
  if (!stat.isDirectory()) return newest;
  try { for (const name of readdirSync(path)) newest = Math.max(newest, newestChange(join(path, name))); }
  catch (error) { if (error.code !== 'ENAMETOOLONG' && (error.code !== 'EACCES' || stat.mode & 0o100)) throw error; }
  return newest;
}
// Each reader returns [pid, working folder] for the processes it can see.
const folderReaders = {
  linux: () => names('/proc').filter(name => /^\d+$/.test(name)).flatMap(pid => {
    try { return [[pid, readlinkSync(join('/proc', pid, 'cwd'))]]; } catch { return []; }
  }),
  darwin() {
    const args = ['-w', '-a', '-d', 'cwd', '-u', String(process.getuid()), '-Fn'];
    const result = spawnSync('/usr/sbin/lsof', args, { env: { LC_ALL: 'C' }, timeout: 10_000, maxBuffer: 4 << 20 });
    check(!result.error && result.status === 0);
    const lines = decoder.decode(result.stdout).split('\n'), rows = []; let pid;
    check(lines.pop() === '');
    for (const line of lines) {
      if (/^p\d+$/.test(line)) pid = line.slice(1);
      else if (pid && line[0] === 'n') rows.push([pid, line.slice(1).replace(/^\/System\/Volumes\/Data(?=\/)/, '')]);
      else check(pid && line[0] === 'f');
    }
    return rows;
  },
};
// The quiet period covers processes a reader cannot see. A platform without a reader throws, and so does a listing
// that lacks this process.
function workingInside(root, platform) {
  // lsof escapes unusual characters, and a Mac path can differ in case from the one the system reports.
  check(platform === 'linux' || /^[ -\[\]-~]+$/.test(root));
  const comparable = path => platform === 'linux' ? path : path.toLowerCase();
  const rows = folderReaders[platform](); check(rows.some(([pid]) => Number(pid) === process.pid));
  return rows.some(([, path]) => contains(comparable(root), comparable(path)));
}
// Whether a proven hunt checkout is out of use. The caller checks or holds the hunt lock. quietMs is how long its records must be
// unchanged; 0 is for the caller whose own hunt just ended.
export function inspectHuntQuiet(candidate, now = Date.now(), platform = process.platform, quietMs = QUIET_MS) {
  let reason = 'state-unavailable';
  try {
    const state = dirname(candidate.path), common = dirname(dirname(state));
    reason = 'state-unavailable';
    const watched = [candidate.adminDir, ...names(state).filter(name => name !== 'tree').map(name => join(state, name))];
    if (quietMs !== 0 && !(now - Math.max(lstatSync(state).ctimeMs, ...watched.map(newestChange)) >= quietMs)) return { status: 'KEEP', reason: 'recent-hunt' };
    reason = 'process-visibility';
    if (workingInside(candidate.path, platform)) return { status: 'KEEP', reason: 'process-active' };
    return { status: 'IDLE' };
  } catch { return { status: 'KEEP', reason }; }
}
