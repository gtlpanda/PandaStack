import { execFileSync, spawnSync } from 'node:child_process';
import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { SAFE_GIT } from '../graphs/autobuild/tool/lib/proc.mjs';
const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const absolute = path => typeof path === 'string' && isAbsolute(path) && !path.includes('\0');
const canonical = path => absolute(path) && resolve(path) === path;
const compare = (a, b) => a === b ? 0 : a === null || b !== null && a < b ? -1 : 1;
const require = (ok, code = 'unavailable') => { if (!ok) throw Object.assign(new Error(code), { code }); };
const marker = path => lstatSync(path, { throwIfNoEntry: false });
const accessible = path => accessSync(path, constants.R_OK | constants.X_OK);
const symbolic = ref => !/[\x00-\x20\x7f~^:?*\[\\]|\.\.|@\{|\.$/.test(ref)
  && ref.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'));
function directory(path, options) {
  const parent = dirname(path); if (path !== parent) directory(parent);
  const stat = lstatSync(path, options); require(stat.isDirectory(), 'unsafe'); return stat; }
function* rawNames(path) { const dir = opendirSync(path, { encoding: 'buffer', bufferSize: 1 });
  try { for (let entry; (entry = dir.readSync());) yield entry.name; } finally { dir.closeSync(); } }
// Enumerate the opened directory without following links or statting its entries.
function* discoveryNames(path, limit) {
  const code = `import itertools, os, sys
flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
search = getattr(os, 'O_SEARCH', getattr(os, 'O_PATH', os.O_RDONLY)) | os.O_DIRECTORY | os.O_NOFOLLOW
fd = os.open('/', search)
for part in sys.argv[1].split('/')[1:]:
 if part:
  child = os.open(part, search, dir_fd=fd)
  os.close(fd)
  fd = child
scan = os.open('.', flags, dir_fd=fd)
os.close(fd)
with os.scandir(scan) as entries:
 for entry in itertools.islice(entries, int(sys.argv[2])):
  sys.stdout.buffer.write(os.fsencode(entry.name) + b"\\0")
os.close(scan)`;
  let bytes, failed = false;
  try {
    bytes = execFileSync('python3', ['-ISu', '-c', code, path, String(limit + 1)], {
      env: { PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 << 20, timeout: 5000,
    });
  } catch (error) { bytes = error.stdout ?? Buffer.alloc(0); failed = true; }
  let start = 0;
  for (let end; (end = bytes.indexOf(0, start)) >= 0; start = end + 1) yield bytes.subarray(start, end);
  require(!failed && start === bytes.length);
}
function markerText(path) {
  const bytes = Buffer.alloc(4097), fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try { const stat = fstatSync(fd); require(stat.isFile() && stat.size <= 4096); let used = 0, count;
    while (used < bytes.length && (count = readSync(fd, bytes, used, bytes.length - used, null))) used += count;
    require(used === stat.size); return bytes.subarray(0, used).toString('latin1');
  } finally { closeSync(fd); } }
function gitMarker(path) { const stat = marker(path); if (!stat) return false;
  if (stat.isDirectory()) accessible(path);
  // Git strips trailing CR/LF only. Never resolve the target while classifying a clone.
  else require(stat.isFile() && /^gitdir: [^\0]+$/.test(markerText(path).replace(/[\r\n]+$/, '')));
  return true; }
function clone(path) { if (gitMarker(join(path, '.git'))) return true;
  const head = join(path, 'HEAD'), objects = join(path, 'objects'), ref = marker(head), storage = marker(objects); if (!ref && !storage) return false;
  require(ref?.isFile() && storage?.isDirectory()); accessible(objects);
  const value = markerText(head).replace(/\n$/, '');
  require(value !== 'ref: refs/heads/.invalid', 'reftable');
  require(objectId.test(value) || value.startsWith('ref: refs/') && symbolic(value.slice(10))); return true; }
function git(repo, ...args) {
  const env = { LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_ALLOW_PROTOCOL: '' };
  for (const name of ['PATH', 'HOME']) if (process.env[name] !== undefined) env[name] = process.env[name];
  return spawnSync('git', ['-C', repo, ...SAFE_GIT, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 3000, maxBuffer: 4 << 20 });
}
const success = result => !result.error && result.status === 0 && result.stderr?.length === 0;
function gitPath(repo, ...args) { const result = git(repo, 'rev-parse', ...args); require(success(result));
  const value = decoder.decode(result.stdout); require(value.endsWith('\n')); return value.slice(0, -1); }
const registration = /^worktree ([^\0]+)\0(?:bare|HEAD ([^\0]+)\0(detached|branch refs\/[^\0]*)(\0locked(?: [^\0]+)?)?(\0prunable(?: [^\0]+)?)?)$/;
const displayBytes = raw => raw.toString('utf8') + ' [bytes=' + raw.toString('hex') + ']';
function worktrees(repo, result, gap, linked, partial) {
  const seen = new Set();
  const bytes = result.stdout ?? Buffer.alloc(0); let start = 0, selected = 0;
  if (!success(result)) gap('listing-unavailable');
  for (let end; (end = bytes.indexOf('\0\0', start)) !== -1;) {
    // One character per byte for the ASCII grammar. Lock and prune reasons are opaque.
    const match = registration.exec(bytes.toString('latin1', start, end));
    const primary = start === 0, [, name, head, state, locked, prunable] = match ?? []; start = end + 2;
    if (!absolute(name) || (!head && !primary)) { gap('listing-malformed'); continue; }
    if (head && (!objectId.test(head) || state.startsWith('branch ') && !symbolic(state.slice(12)))) gap('listing-malformed');
    const raw = Buffer.from(name, 'latin1');
    let path;
    try { path = decoder.decode(raw); }
    catch {
      gap('listing-name-invalid');
      partial('worktree', displayBytes(raw), 'listing-name-invalid', { locked: !!locked, prunable: !!prunable });
      continue;
    }
    if (head && path === repo) selected++;
    if (seen.has(path)) { gap('duplicate-registration'); continue; }
    seen.add(path); if (!primary) linked.set(path, { locked: Boolean(locked), prunable: Boolean(prunable),
      nonlocal: state !== 'detached' && !state.startsWith('branch refs/heads/') }); }
  if (start !== bytes.length) gap('listing-malformed');
  if (selected !== 1) gap('selected-checkout-count');
  return selected === 1;
}
const identity = stat => [stat.dev, stat.ino, stat.ctimeNs].join(':');
function registrationStamp(common) {
  const options = { bigint: true }, root = join(common, 'worktrees');
  const stamp = [identity(directory(common, options))];
  const base = lstatSync(root, { ...options, throwIfNoEntry: false });
  if (!base) return stamp.join('\n');
  require(base.isDirectory());
  stamp.push(identity(base));
  const entries = [];
  for (const raw of rawNames(root)) {
    require(entries.length < 8192);
    const name = decoder.decode(raw), admin = join(root, name);
    const folder = directory(admin, options);
    const pointer = lstatSync(join(admin, 'gitdir'), { ...options, throwIfNoEntry: false });
    require(!pointer || pointer.isFile());
    entries.push(JSON.stringify([name, identity(folder), pointer && identity(pointer)]));
  }
  return stamp.concat(entries.sort()).join('\n');
}
function guardedListing(repo, common) {
  const before = registrationStamp(common);
  const result = git(repo, 'worktree', 'list', '--porcelain', '-z');
  require(registrationStamp(common) === before);
  return result;
}
function checkout(path, common) {
  const file = join(path, '.git');
  if (file === common) { directory(file); return; }
  const read = p => decoder.decode(Buffer.from(markerText(p), 'latin1')).replace(/[\r\n]+$/, '');
  const pointer = read(file);
  require(pointer.startsWith('gitdir: '));
  const admin = resolve(path, pointer.slice(8));
  require(dirname(admin) === join(common, 'worktrees'));
  directory(admin);
  require(resolve(admin, read(join(admin, 'commondir'))) === common && resolve(admin, read(join(admin, 'gitdir'))) === file);
}
function uncertain(reason) {
  return { uncertain: true, bytes: null, sizeReason: reason, reason: 'uncertain' };
}
function measure(item, gap, expected, common) {
  const options = { bigint: true }, seen = new Set(), directories = new Map();
  let root, visited = 0, blocks = 0n;
  const stamp = s => [s.dev, s.ino, s.mtimeNs, s.ctimeNs, s.size, s.blocks].join(':');
  function walk(path, depth) {
    require(++visited <= 1_000_000 && depth <= 128, 'limit');
    const stat = depth ? lstatSync(path, options) : (root = directory(path, options));
    if (!depth) {
      require(identity(root) === expected, 'changed');
      if (item.kind === 'worktree' || item.kind === 'hunt') {
        try { checkout(path, common); } catch { require(false, 'checkout-mismatch'); }
      }
      if (item.kind === 'clone') require(clone(path), 'changed');
    }
    require([stat.dev, stat.ino, stat.blocks].every(n => typeof n === 'bigint' && n >= 0n));
    require(stat.dev === root.dev, 'unsafe'); require(stat.isDirectory() || stat.isFile() || stat.isSymbolicLink());
    if (!seen.has(stat.ino)) { seen.add(stat.ino); blocks += stat.blocks; }
    if (!stat.isDirectory()) return;
    directories.set(path, stamp(stat));
    for (const raw of rawNames(path)) {
      let name; try { name = decoder.decode(raw); } catch { require(false, 'name-invalid'); }
      walk(join(path, name), depth + 1); } }
  try {
    require(canonical(item.path), 'unsafe'); walk(item.path, 0);
    // Revisit parents before children after *all* siblings have been measured.
    for (const [path, before] of directories) {
      const after = lstatSync(path, options);
      require(after.isDirectory() && stamp(after) === before, 'changed');
    }
    return { bytes: blocks * 512n };
  } catch (error) {
    if (!root && item.kind === 'worktree' && error.code === 'ENOENT') return uncertain('missing');
    const code = ['unsafe', 'limit', 'name-invalid', 'changed', 'checkout-mismatch'].includes(error.code) ? error.code : 'unavailable';
    gap('size', item.path, 'size-' + code); return uncertain(code === 'name-invalid' ? 'unavailable' : code); } }
export function inventory(repo, clonesRoot) {
  const identities = new Map(), items = [], diagnostics = new Map(), linked = new Map();
  const gap = (scope, path, code) => diagnostics.set(JSON.stringify([scope, path, code]), { scope, path, code });
  const add = (kind, path, extra) => items.push({ kind, path, reason: 'report-only-' + kind, ...extra });
  const partial = (kind, path, reason, extra) => add(kind, path, {
    ...extra, ...uncertain(reason), displayOnly: true,
  });
  const source = scope => {
    let remaining = 65536;
    const failed = (path, error, kind = 'source') => {
      const code = 'scan-' + (['unsafe', 'limit', 'changed'].includes(error.code) ? error.code : 'unavailable');
      gap(scope, path, code);
      if (!linked.has(path)) partial(kind, path, code);
    };
    const ordinary = (path, kind, optional = false) => {
      try {
        const stat = lstatSync(path, { bigint: true, throwIfNoEntry: !optional });
        if (stat?.isDirectory() && !identities.has(path)) identities.set(path, identity(stat));
        require(!stat?.isSymbolicLink(), 'unsafe');
        return stat?.isDirectory();
      } catch (error) { failed(path, error, kind); return false; }
    };
    return (path, kind, visit, prefix = '') => {
      if (remaining < 0) return;
      const options = { bigint: true };
      let before;
      try { before = identity(directory(path, options)); } catch (error) { if (error.code !== 'ENOENT') failed(path, error); return; }
      const names = [], invalid = [], filter = Buffer.from(prefix); let count = 0;
      try { for (const raw of discoveryNames(path, Math.min(8192, remaining))) {
        remaining--; require(++count <= 8192 && remaining >= 0, 'limit');
        if (!raw.subarray(0, filter.length).equals(filter)) continue;
        try { names.push(decoder.decode(raw)); } catch { invalid.push(raw); }
      } } catch (error) { failed(path, error); }
      try { require(identity(directory(path, options)) === before, 'changed'); }
      catch (error) { failed(path, error); return; }
      for (const raw of invalid) {
        gap(scope, path, 'scan-name-invalid');
        partial(kind, join(path, displayBytes(raw)), 'scan-name-invalid');
      }
      for (const name of names.sort()) {
        const child = join(path, name);
        if (ordinary(child, kind)) visit(child, name, ordinary);
      } }; };
  let common; if (!canonical(repo)) gap('repo', null, 'root-invalid');
  else try {
    directory(repo); accessible(repo); require(gitMarker(join(repo, '.git')) && gitPath(repo, '--show-toplevel') === repo);
    const path = gitPath(repo, '--path-format=absolute', '--git-common-dir'); require(canonical(path)); directory(path); accessible(path); common = path;
  } catch { gap('repo', repo, 'root-unavailable'); }
  let complete = true, listing;
  if (common) {
    try { listing = guardedListing(repo, common); }
    catch { complete = false; gap('worktrees', repo, 'registration-unavailable'); }
    const selected = !listing || worktrees(repo, listing, code => {
      complete = false; gap('worktrees', repo, code);
    }, linked, partial);
    try { require(selected); checkout(repo, common); }
    catch { partial('checkout', repo, 'checkout-mismatch'); gap('repo', repo, 'checkout-mismatch'); common = null; }
  }
  if (common) {
    for (const path of linked.keys()) {
      try { if (canonical(path)) identities.set(path, identity(directory(path, { bigint: true }))); }
      catch { /* Measurement reports the unavailable registration. */ }
    }
    source('hunts')(join(common, 'bughunt'), 'hunt-state', (state, key, ordinary) => {
      const path = join(state, 'tree'); if (!ordinary(path, 'hunt', true)) return;
      const registration = linked.get(path), missing = complete ? false : null;
      add('hunt', path, { key, registered: registration ? true : missing,
        ...(registration ?? { locked: missing, prunable: missing }) });
      linked.delete(path); });
    const admin = (base, scan) => { const dev = join(base, 'harness-dev');
      scan(dev, 'installation', path => add('installation', path), 'kit-');
      scan(join(dev, 'native-runs'), 'run', path => add('run', path)); };
    admin(common, source('common-admin')); const retained = source('retained-admin');
    retained(join(common, 'worktrees'), 'admin', base => admin(base, retained));
    for (const [path, flags] of linked) add('worktree', path, flags);
  }
  if (clonesRoot !== undefined && !canonical(clonesRoot)) gap('clones', null, 'root-invalid');
  else try {
    const optional = clonesRoot === undefined;
    if (optional) { const home = homedir(); require(canonical(home)); directory(home); accessible(home); clonesRoot = join(home, 'autobuild'); }
    if (!optional || marker(clonesRoot)) { directory(clonesRoot); accessible(clonesRoot);
      source('clones')(clonesRoot, 'clone', path => {
        try { if (clone(path)) add('clone', path); }
        catch (error) {
          const code = error.code === 'reftable' ? 'reftable' : 'marker-uncertain';
          gap('clones', path, code); add('clone', path, uncertain(code));
        }
      }); }
  } catch { gap('clones', clonesRoot ?? null, 'root-unavailable'); }
  function assess(item) {
    if (item.uncertain) return item;
    const reason = item.nonlocal ? 'nonlocal-head' : item.registered === false ? 'registration-missing'
      : !complete && ['worktree', 'hunt'].includes(item.kind) ? 'listing-incomplete' : null;
    const result = reason ? uncertain(reason) : measure(item, gap, identities.get(item.path), common);
    return { ...item, ...result };
  }
  let measured = items.sort((a, b) => compare(a.path, b.path) || compare(a.kind, b.kind)).map(assess);
  if (common && complete && listing) try {
    const current = guardedListing(repo, common);
    require(success(current) && listing.stdout.equals(current.stdout));
  } catch {
    gap('worktrees', repo, 'listing-changed');
    measured = measured.map(item => ['worktree', 'hunt'].includes(item.kind) ? {
      ...item, ...uncertain('listing-changed'), registered: null, locked: null, prunable: null,
    } : item);
  }
  const ordered = [...diagnostics.values()].sort((a, b) => compare(a.scope, b.scope) || compare(a.path, b.path) || compare(a.code, b.code));
  return { items: measured, diagnostics: ordered, incomplete: diagnostics.size > 0 }; }
