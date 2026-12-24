import { spawnSync } from 'node:child_process';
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
function* rawNames(path) { const dir = opendirSync(path, { encoding: 'buffer' });
  try { for (let entry; (entry = dir.readSync());) yield entry.name; } finally { dir.closeSync(); } }
function markerText(path) {
  const bytes = Buffer.alloc(4097), fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try { const stat = fstatSync(fd); require(stat.isFile() && stat.size <= 4096); let used = 0, count;
    while (used < bytes.length && (count = readSync(fd, bytes, used, bytes.length - used, null))) used += count;
    require(used === stat.size); return decoder.decode(bytes.subarray(0, used));
  } finally { closeSync(fd); } }
function gitMarker(path) { const stat = marker(path); if (!stat) return false;
  if (stat.isDirectory()) accessible(path);
  else require(stat.isFile() && /^gitdir: [^\0\r\n]+(?:\r?\n)?$/.test(markerText(path))); return true; }
function clone(path) { if (gitMarker(join(path, '.git'))) return true;
  const head = join(path, 'HEAD'), objects = join(path, 'objects'), ref = marker(head), storage = marker(objects); if (!ref && !storage) return false;
  require(ref?.isFile() && storage?.isDirectory()); accessible(objects);
  const value = markerText(head).replace(/\n$/, '');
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
const registration = /^worktree ([^\0]+)\0(?:bare|HEAD ([^\0]+)\0(detached|branch refs\/heads\/[^\0]*)(\0locked(?: [^\0]+)?)?(\0prunable(?: [^\0]+)?)?)$/;
function worktrees(repo, gap, linked) {
  const result = git(repo, 'worktree', 'list', '--porcelain', '-z'), seen = new Set();
  const bytes = result.stdout ?? Buffer.alloc(0); let start = 0, selected = 0;
  if (!success(result)) gap('listing-unavailable');
  for (let end; (end = bytes.indexOf('\0\0', start)) !== -1;) {
    let match; try { match = registration.exec(decoder.decode(bytes.subarray(start, end))); } catch { /* Invalid record bytes. */ }
    const primary = start === 0, [, path, head, state, locked, prunable] = match ?? []; start = end + 2;
    if (!absolute(path) || (head ? !objectId.test(head) : !primary) || state?.startsWith('branch ') && !symbolic(state.slice(18))) { gap('listing-malformed'); continue; }
    if (head && path === repo) selected++;
    if (seen.has(path)) { gap('duplicate-registration'); continue; }
    seen.add(path); if (!primary) linked.set(path, { locked: Boolean(locked), prunable: Boolean(prunable) }); }
  if (start !== bytes.length) gap('listing-malformed');
  if (selected !== 1) gap('selected-checkout-count'); }
function measure(item, gap) {
  const options = { bigint: true }, seen = new Set(); let root, visited = 0, blocks = 0n;
  function walk(path, depth) {
    require(++visited <= 1_000_000 && depth <= 128, 'limit');
    const stat = depth ? lstatSync(path, options) : (root = directory(path, options));
    require([stat.dev, stat.ino, stat.blocks].every(n => typeof n === 'bigint' && n >= 0n));
    require(stat.dev === root.dev, 'unsafe'); require(stat.isDirectory() || stat.isFile() || stat.isSymbolicLink());
    if (!seen.has(stat.ino)) { seen.add(stat.ino); blocks += stat.blocks; }
    if (stat.isDirectory()) for (const raw of rawNames(path)) {
      let name; try { name = decoder.decode(raw); } catch { require(false, 'name-invalid'); }
      walk(join(path, name), depth + 1); } }
  try { require(canonical(item.path), 'unsafe'); walk(item.path, 0); return { bytes: blocks * 512n }; } catch (error) {
    if (!root && item.kind === 'worktree' && error.code === 'ENOENT') return { bytes: null, sizeReason: 'missing' };
    const code = ['unsafe', 'limit', 'name-invalid'].includes(error.code) ? error.code : 'unavailable';
    gap('size', item.path, 'size-' + code); return { bytes: null, sizeReason: code === 'name-invalid' ? 'unavailable' : code }; } }
export function inventory(repo, clonesRoot) {
  const items = [], diagnostics = new Map(), linked = new Map();
  const gap = (scope, path, code) => diagnostics.set(JSON.stringify([scope, path, code]), { scope, path, code });
  const add = (kind, path, extra) => items.push({ kind, path, reason: 'report-only-' + kind, ...extra });
  const source = scope => {
    let remaining = 65536;
    const failed = (path, error) => gap(scope, path, 'scan-' + (['unsafe', 'limit'].includes(error.code) ? error.code : 'unavailable'));
    const ordinary = path => { try { const stat = marker(path); require(!stat?.isSymbolicLink(), 'unsafe'); return stat?.isDirectory(); }
      catch (error) { failed(path, error); return false; } };
    return (path, visit, prefix = '') => {
      if (remaining < 0) return;
      try { directory(path); } catch (error) { if (error.code !== 'ENOENT') failed(path, error); return; }
      const names = []; let count = 0;
      try { for (const raw of rawNames(path)) {
        remaining--; require(++count <= 8192 && remaining >= 0, 'limit');
        try { names.push(decoder.decode(raw)); } catch { gap(scope, path, 'scan-name-invalid'); }
      } } catch (error) { failed(path, error); return; }
      for (const name of names.sort()) {
        if (remaining < 0) break;
        // Filter before lstat. Only in-scope entries need a directory check.
        if (!name.startsWith(prefix)) continue;
        const child = join(path, name);
        if (ordinary(child)) visit(child, name, ordinary);
      } }; };
  let common; if (!canonical(repo)) gap('repo', null, 'root-invalid');
  else try {
    directory(repo); accessible(repo); require(gitMarker(join(repo, '.git')) && gitPath(repo, '--show-toplevel') === repo);
    const path = gitPath(repo, '--path-format=absolute', '--git-common-dir'); require(canonical(path)); directory(path); accessible(path); common = path;
  } catch { gap('repo', repo, 'root-unavailable'); }
  if (common) { worktrees(repo, code => gap('worktrees', repo, code), linked);
    source('hunts')(join(common, 'bughunt'), (state, key, ordinary) => {
      const path = join(state, 'tree'); if (!ordinary(path)) return;
      add('hunt', path, { key, ...(linked.get(path) ?? { locked: false, prunable: false }) }); linked.delete(path); });
    const admin = (base, scan) => { const dev = join(base, 'harness-dev');
      scan(dev, path => add('installation', path), 'kit-');
      scan(join(dev, 'native-runs'), path => add('run', path)); };
    admin(common, source('common-admin')); const retained = source('retained-admin');
    retained(join(common, 'worktrees'), base => admin(base, retained));
    for (const [path, flags] of linked) add('worktree', path, flags);
  }
  if (clonesRoot !== undefined && !canonical(clonesRoot)) gap('clones', null, 'root-invalid');
  else try {
    const optional = clonesRoot === undefined;
    if (optional) { const home = homedir(); require(canonical(home)); directory(home); accessible(home); clonesRoot = join(home, 'autobuild'); }
    if (!optional || marker(clonesRoot)) { directory(clonesRoot); accessible(clonesRoot);
      source('clones')(clonesRoot, path => {
        try { if (clone(path)) add('clone', path); }
        catch { gap('clones', path, 'marker-uncertain'); add('clone', path, { reason: 'clone-uncertain', bytes: null, sizeReason: 'unavailable' }); }
      }); }
  } catch { gap('clones', clonesRoot ?? null, 'root-unavailable'); }
  const measured = items.sort((a, b) => compare(a.path, b.path) || compare(a.kind, b.kind)).map(item => 'bytes' in item ? item : { ...item, ...measure(item, gap) });
  const ordered = [...diagnostics.values()].sort((a, b) => compare(a.scope, b.scope) || compare(a.path, b.path) || compare(a.code, b.code));
  return { items: measured, diagnostics: ordered, incomplete: diagnostics.size > 0 }; }
