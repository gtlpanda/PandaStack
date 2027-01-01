import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { test as nodeTest } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test as workflowTest } from '../scripts/workflow-harness.mjs';
const test = pathToFileURL(process.argv[1]).href === import.meta.url ? nodeTest : workflowTest;
const sentinel = 'fixture-sentinel', denied = () => { throw Object.assign(Error(sentinel), { code: 'EACCES' }); };
const pathProbes = ['accessSync', 'existsSync', 'lstatSync', 'openSync', 'opendirSync', 'readFileSync', 'readdirSync', 'readlinkSync', 'realpathSync', 'statSync'];
// Node's module loader resolves and reads each imported .mjs file through these same functions.
const loaderRead = (key, p) => String(p).endsWith('.mjs') &&
  (key === 'realpathSync' ? typeof p === 'string' : ['readFileSync', 'openSync'].includes(key) && p instanceof URL);
const record = (path, mode = 'detached', flags = '') => `worktree ${path}\0${mode === 'bare' ? mode : `HEAD ${'a'.repeat(40)}\0${mode}${flags}`}\0\0`;
const reply = (stdout, patch) => ({ status: 0, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0), ...patch });
const dir = path => (fs.mkdirSync(path, { recursive: true }), path), put = (p, data) => (dir(dirname(p)), fs.writeFileSync(p, data), p);
const row = (r, p) => r.items.find(item => item.path === p), paths = r => r.items.map(item => item.path);
const gap = (r, scope, code, p) => assert.ok(r.incomplete && r.diagnostics.some(d => d.scope === scope &&
  d.code === code && (p === undefined || d.path === p)), `${scope}/${code}: ${JSON.stringify(r.diagnostics)}`);
const size = item => [item.bytes, item.sizeReason], blocks = (f, p) => f.probe(p, { bigint: true }).blocks;
const snapshot = root => ['', ...fs.readdirSync(root, { recursive: true }).sort()].map(name => {
  const p = join(root, name), s = fs.lstatSync(p); return [name, s.mode, s.isDirectory() ? null : s.isSymbolicLink() ? fs.readlinkSync(p) : fs.readFileSync(p)]; });
async function fixture(work) {
  const root = fs.mkdtempSync(join(fs.realpathSync(os.tmpdir()), 'gc-command-'));
  const env = { ...process.env }, undo = [], calls = [], probes = [], probe = fs.lstatSync, read = fs.opendirSync;
  const patch = (obj, key, value) => { const prev = obj[key]; undo.unshift(() => { obj[key] = prev; }); obj[key] = value; syncBuiltinESMExports(); };
  try {
    const home = process.env.HOME = dir(join(root, 'home')), repo = dir(join(root, 'repo')), common = dir(join(repo, '.git')), clones = dir(join(home, 'autobuild'));
    process.env.GIT_DIR = process.env.GIT_WORK_TREE = sentinel;
    const clone = dirname(dir(join(clones, 'clone/.git')));
    const gitEnv = { ...process.env.PATH !== undefined && { PATH: process.env.PATH }, HOME: home, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_ALLOW_PROTOCOL: '' };
    const mock = (listing = record(repo), overrides = []) => {
      calls.length = probes.length = 0; const replies = [reply(repo + '\n'), reply(common + '\n'), reply(listing)];
      patch(cp, 'spawnSync', (...args) => { const i = calls.push(args) - 1; return overrides[i] ?? replies[Math.min(i, 2)]; }); };
    const track = (stat = probe, keys = ['lstatSync']) => keys.forEach(key => {
      const original = key === 'lstatSync' ? stat : fs[key];
      patch(fs, key, (p, ...args) => { if (!loaderRead(key, p)) probes.push(p); return original(p, ...args); }); });
    return await work({ root, home, repo, common, clones, clone, patch, gitEnv, mock, calls, probes, track, probe, read, execute: cp.execFileSync });
  } finally {
    for (const restore of undo) restore();
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env); syncBuiltinESMExports();
    fs.rmSync(root, { recursive: true, force: true }); } }
const { inventory } = await fixture(async f => {
  f.mock(); f.track(undefined, pathProbes); f.patch(process.argv, 1, join(f.root, 'missing-entry'));
  const loaded = await import('../scripts/gc.mjs');
  assert.deepEqual([f.calls, f.probes], [[], []]); return loaded; });
await test('inventory import produces no output in its own process', () => {
  const url = new URL('../scripts/gc.mjs', import.meta.url);
  const result = cp.spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(url.href)})`]);
  assert.deepEqual([result.status, String(result.stdout), String(result.stderr)], [0, '', '']);
});
await test('real checkout selection is silent, deterministic and read-only', () => fixture(f => {
  const git = (...args) => cp.execFileSync('git', ['-C', f.repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { env: f.gitEnv });
  const linked = join(f.root, 'linked'); git('init', '-q', '--template='); git('commit', '--allow-empty', '-qm', 'fixture');
  git('worktree', 'add', '-q', '--detach', linked); fs.symlinkSync(linked, join(f.root, 'alias'));
  const before = snapshot(f.root), expected = inventory(f.repo, f.clones);
  assert.deepEqual([inventory(linked), inventory(f.repo), expected.incomplete, snapshot(f.root)], [expected, expected, false, before]);
  assert.deepEqual(expected.items.map(item => [item.path, item.kind]), [[f.clone, 'clone'], [linked, 'worktree']]);
  f.mock(record(f.repo) + record(linked)); assert.deepEqual(inventory(f.repo), expected);
  const flags = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false'],
    listing = ['worktree', 'list', '--porcelain', '-z'],
    args = [['rev-parse', '--show-toplevel'], ['rev-parse', '--path-format=absolute', '--git-common-dir'], listing, listing];
  assert.deepEqual(f.calls, args.map(argv => ['git', ['-C', f.repo, ...flags, ...argv],
    { env: f.gitEnv, stdio: ['ignore', 'pipe', 'pipe'], timeout: 3000, maxBuffer: 4 << 20 }])); }));
await test('invalid checkout and common paths stop Git and preserve clones', () => fixture(f => {
  const alias = join(f.root, 'alias'), deniedPath = join(f.root, 'denied'), nested = dir(join(f.repo, 'nested')); fs.symlinkSync(f.repo, alias);
  const invalid = ['relative', f.repo + '\0', f.repo + '/.'], unavailable = [deniedPath, join(f.root, 'absent'), alias + '/nested', f.home, nested];
  const top = [reply(f.root + '\n'), reply([255, 10]), reply('', { status: 1 }), reply('', { error: Error(sentinel) }), reply(f.repo + '\n', { stderr: Buffer.from(sentinel) })];
  f.track((p, ...args) => p === deniedPath ? denied() : f.probe(p, ...args), pathProbes);
  for (const [p, overrides] of [...[...invalid, ...unavailable].map(p => [p, []]), ...top.map(r => [f.repo, [r]]),
    ...['relative', deniedPath, alias + '/below'].map(p => [f.repo, [undefined, reply(p + '\n')]]), [f.repo, [undefined, top[2]]]]) {
    f.mock(undefined, overrides); const r = inventory(p, f.clones), bad = invalid.includes(p);
    assert.deepEqual(r.diagnostics, [{ scope: 'repo', path: bad ? null : p, code: bad ? 'root-invalid' : 'root-unavailable' }]);
    assert.deepEqual([r.incomplete, paths(r), f.calls.length], [true, [f.clone], overrides.length]);
    assert.ok(!f.probes.some(q => q.startsWith(alias + '/') || /\/(bughunt|harness-dev|worktrees)(\/|$)/.test(q)));
    if (bad) assert.ok(f.probes.every(q => q === '/' || q === f.clones || q.startsWith(f.clones + '/') || f.clones.startsWith(q + '/')));
    if (p.startsWith(alias + '/') || String(overrides[1]?.stdout).startsWith(alias + '/')) assert.ok(f.probes.includes(alias)); } }));
await test('listing recovers literal rows and admin discoveries with scoped faults', () => fixture(f => {
  const [hunt, orphan, kit, run, retainedKit, commonRun] = ['bughunt/h/tree', 'bughunt/orphan/tree', 'harness-dev/kit-one',
    'worktrees/retained/harness-dev/native-runs/run', 'worktrees/retained/harness-dev/kit-two', 'harness-dev/native-runs/other'].map(p => dir(join(f.common, p)));
  registered(f, hunt);
  const missing = join(f.root, 'gone'), normalized = join(f.root, 'unsafe'), unsafe = normalized + '/.', tail = join(f.root, 'tail');
  for (const path of ['harness-dev/nested/kit-lookalike', 'bughunt/nested/sub/tree', 'harness-dev/native-runs/other/nested',
    'worktrees/retained/harness-dev/native-runs/run/nested', 'worktrees/retained/nested/harness-dev/kit-lookalike']) dir(join(f.common, path));
  f.track(undefined, pathProbes); const flags = `\0locked ${sentinel}\0prunable ${sentinel}`, primary = record(f.repo), rest = record(hunt, 'detached', flags) + record(missing, 'detached', flags);
  const malformed = 'listing-malformed', selected = 'selected-checkout-count', duplicate = 'duplicate-registration';
  for (const [first, extra, codes = [], failed] of [[primary, ''], [record(f.root, 'bare'), primary], [record(f.repo, 'bare'), null, [selected]], ['', null, [selected]],
    [primary, primary, [duplicate, selected]], [primary, record(missing), [duplicate]], [primary, record(unsafe)], [primary, record(tail).slice(0, -1), [malformed]],
    [primary, record(tail, 'bare'), [malformed]], [sentinel + '\0\0', primary, [malformed]], [Buffer.from([255, 0, 0]), primary, [malformed]], [primary, '', ['listing-unavailable'], true]]) {
    const bytes = Buffer.concat((extra === null ? [first] : [first, rest, extra]).map(v => Buffer.from(v)));
    f.mock(bytes, failed ? [,, reply(bytes, { status: 1, stderr: Buffer.from(sentinel) })] : []);
    const result = inventory(f.repo);
    if (codes.includes(selected)) {
      assert.deepEqual(paths(result), [f.clone, f.repo].sort());
      assert.ok(result.incomplete && row(result, f.repo).uncertain);
      assert.deepEqual(result.diagnostics.filter(d => d.scope === 'worktrees').map(d => d.code), codes);
      continue;
    }
    const { kind, key, locked, prunable } = row(result, hunt);
    assert.deepEqual(result.diagnostics.filter(d => d.scope === 'worktrees').map(d => d.code), codes);
    assert.deepEqual([kind, key, locked, prunable], ['hunt', 'h', extra !== null, extra !== null]);
    if (extra !== null) { const item = row(result, missing); assert.deepEqual([item.kind, item.locked, item.prunable, ...size(item)], ['worktree', true, true, null, codes.length ? 'listing-incomplete' : 'missing']); }
    assert.deepEqual([kit, run, orphan, retainedKit, commonRun].map(p => row(result, p).kind), ['installation', 'run', 'hunt', 'installation', 'run']);
    const expected = [hunt, orphan, kit, run, retainedKit, commonRun, f.clone]; if (extra !== null) expected.push(missing);
    if (extra === primary && first !== primary) expected.push(f.repo);
    if (extra === record(unsafe)) { expected.push(unsafe); assert.deepEqual(size(row(result, unsafe)), [null, 'unsafe']); assert.ok(!f.probes.includes(unsafe) && !f.probes.includes(normalized)); }
    const serialized = JSON.stringify(result, (_, v) => typeof v === 'bigint' ? String(v) : v);
    assert.deepEqual([paths(result), result.incomplete, serialized.includes(sentinel)], [expected.sort(), Boolean(codes.length || expected.includes(unsafe)), false]); } }));
await test('clone markers and listing branches share strict ref validation', () => fixture(f => {
  const target = join(f.root, 'unprobed'), bare = join(f.clones, 'bare'), head = join(bare, 'HEAD'), gitfile = dirname(put(join(f.clones, 'gitfile/.git'), `gitdir: ${target}\r\n`));
  const objects = dir(join(bare, 'objects')), linked = dir(join(f.root, 'linked')), listing = record(f.repo) + record(linked);
  registered(f, linked);
  const nested = dirname(dir(join(f.clones, 'ordinary/nested/.git'))); f.track(undefined, pathProbes);
  const uncertain = r => { gap(r, 'clones', 'marker-uncertain', bare);
    const { reason, bytes, sizeReason } = row(r, bare); assert.deepEqual([reason, bytes, sizeReason], ['uncertain', null, 'marker-uncertain']); };
  for (const suffix of ['team/topic', '', 'x//y', 'x/', 'x/.y', 'x/y.lock/z', 'x..y', 'x@{y', 'x.', ...[...' ~^:?*[\\', '\x01', '\x7f'].map(c => 'x' + c + 'y')]) {
    put(head, `ref: refs/${suffix}\n`); f.mock(record(f.repo) + record(linked, 'branch refs/heads/' + suffix)); const r = inventory(f.repo);
    assert.ok(row(r, f.clone) && row(r, gitfile) && !row(r, nested));
    assert.ok(!f.probes.some(p => p === target || p.startsWith(target + '/') || p.startsWith(join(bare, 'refs'))));
    if (suffix === 'team/topic') assert.deepEqual([r.incomplete, row(r, linked)?.kind, row(r, bare)?.reason], [false, 'worktree', 'report-only-clone']);
    else { gap(r, 'worktrees', 'listing-malformed'); assert.deepEqual(size(row(r, linked)), [null, 'listing-incomplete']); uncertain(r); } }
  const access = fs.accessSync, fstat = fs.fstatSync;
  for (const [text, marker] of [['a'.repeat(40)], ['b'.repeat(64) + '\n'], [null], [''], [Buffer.from([255])], ['z'.repeat(4097)],
    ...['missing', 'file', 'symlink', 'denied', 'short'].map(marker => ['ref: refs/ok', marker])]) {
    fs.rmSync(head, { force: true }); fs.rmSync(objects, { recursive: true, force: true }); if (text !== null) put(head, text);
    if (marker === 'file') put(objects, ''); else if (marker === 'symlink') fs.symlinkSync(target, objects); else if (marker !== 'missing') dir(objects);
    f.patch(fs, 'accessSync', (p, ...args) => marker === 'denied' && p === objects ? denied() : access(p, ...args));
    f.patch(fs, 'fstatSync', (...args) => { const stat = fstat(...args); if (marker === 'short') stat.size++; return stat; });
    f.mock(); const r = inventory(f.repo);
    if (/^(a{40}|b{64}\n)$/.test(String(text))) assert.equal(row(r, bare).reason, 'report-only-clone'); else uncertain(r); }
  f.patch(fs, 'fstatSync', fstat);
  const alias = join(f.root, 'alias'); fs.symlinkSync(f.clones, alias);
  for (const [p, code] of [['relative'], [f.clones + '\0'], [f.clones + '/.'], [alias, 'root-unavailable'], [target, 'root-unavailable']]) {
    f.mock(listing); const r = inventory(f.repo, p); gap(r, 'clones', code ?? 'root-invalid'); assert.ok(row(r, linked));
    assert.ok(!f.probes.some(q => q.startsWith(p + '/') || q === f.clone || (!code && q === p))); }
  fs.rmSync(f.clones, { recursive: true }); f.mock(listing); assert.equal(inventory(f.repo).incomplete, false);
  f.patch(os, 'homedir', () => target); f.mock(listing); const r = inventory(f.repo); gap(r, 'clones', 'root-unavailable'); assert.ok(row(r, linked)); }));
await test('throwing fixtures restore hooks, built-ins, environment and temporary roots', async () => {
  const state = () => [process.stdout.write, process.stderr.write, fs.lstatSync, cp.spawnSync, { ...process.env }]; const before = state(); let root;
  await assert.rejects(fixture(f => {
    root = f.root; f.track(); f.mock(); process.env.PANDASTACK_GC_FIXTURE_THROW = sentinel; throw Error(sentinel);
  }), { message: sentinel }); assert.deepEqual([state(), fs.existsSync(root)], [before, false]); });
function streams(f, entries) { const opened = new Set(), busy = new Set();
  f.patch(cp, 'execFileSync', (file, args, opts) => {
    const chunks = [];
    if (file === 'python3') {
      try {
        const names = entries(args.at(-2));
        if (names) {
          for (const name of names) {
            chunks.push(Buffer.from(name), Buffer.from([0]));
            if (chunks.length >= Number(args.at(-1)) * 2) break;
          }
          return Buffer.concat(chunks);
        }
      } catch (error) { throw Object.assign(error, { stdout: Buffer.concat(chunks) }); }
    }
    return f.execute(file, args, opts);
  });
  f.patch(fs, 'opendirSync', (p, opts) => {
    const names = entries(p), d = names ? null : f.read(p, opts); opened.add(p);
    const handle = { readSync() { const name = names?.next().value; return d ? d.readSync() : name === undefined ? null : { name: Buffer.from(name) }; },
      closeSync() { d?.closeSync(); busy.delete(handle); } };
    busy.add(handle); return handle; }); return { opened, busy }; }
function* names(count) { for (let i = 0; i < count; i++) yield String(i); }
await test('all item kinds measure large flat and nested streams and physical allocation', () => fixture(f => {
  const linked = dir(join(f.root, 'linked')), leaf = put(join(f.root, 'external'), 'target'), template = f.probe(leaf, { bigint: true });
  const roots = [linked, ...['bughunt/k/tree', 'harness-dev/kit-large', 'harness-dev/native-runs/run'].map(p => dir(join(f.common, p))), f.clone];
  registered(f, linked); registered(f, roots[1], 'hunt');
  for (const nested of [false, true]) {
    const measured = roots.map(p => nested ? dir(join(p, 'node_modules/pkg/node_modules')) : p), base = roots.map(p => [p, ...fs.readdirSync(p, { recursive: true }).map(n => join(p, n))].reduce((sum, p) => sum + blocks(f, p), 0n));
    f.track((p, ...args) => measured.includes(dirname(p)) && /^\d+$/.test(basename(p)) ?
      Object.assign(Object.create(template), { ino: 1_000_000_000n + BigInt(basename(p)), blocks: basename(p) === '9000' ? 7n : 2n }) : f.probe(p, ...args));
    const { busy } = streams(f, p => measured.includes(p) ? (function* () { yield* names(9001); yield* fs.readdirSync(p); })() : null);
    f.mock(record(f.repo) + record(linked) + record(roots[1])); const r = inventory(f.repo); assert.equal(r.incomplete, false); assert.equal(busy.size, 0);
    assert.deepEqual(roots.map(p => row(r, p).bytes), base.map(n => (n + 18007n) * 512n)); }
  const physical = dir(join(f.root, 'physical')), file = put(join(physical, 'file'), 'physical'), link = join(physical, 'link');
  registered(f, physical, 'physical');
  fs.linkSync(file, join(physical, 'hard')); fs.symlinkSync(leaf, link); f.mock(record(f.repo) + record(physical));
  f.track((p, ...args) => Object.assign(f.probe(p, ...args), p === link ? { blocks: 3n } : p === leaf ? { blocks: 11n } : {}), pathProbes);
  assert.equal(row(inventory(f.repo), physical).bytes, (blocks(f, physical) + blocks(f, join(physical, '.git')) + blocks(f, file) + 3n) * 512n); assert.ok(f.probes.includes(link) && !f.probes.includes(leaf)); }));
await test('reader failures and discovery budgets preserve independent rows', () => fixture(f => {
  const linked = dir(join(f.root, 'linked')), hunts = dir(join(f.common, 'bughunt')), bom = '\uFEFFname', replacement = '\uFFFD';
  registered(f, linked);
  const huntPaths = [bom, 'name', replacement].map(n => dir(join(hunts, n, 'tree'))), kit = dir(join(f.common, 'harness-dev/kit-saved'));
  const retained = Array.from({ length: 9 }, (_, i) => dir(join(f.common, 'worktrees', String(i), 'harness-dev')));
  const files = ['name', bom, replacement].map(n => put(join(linked, n), n)), bad = Buffer.from([255, 120]), template = f.probe(files[0], { bigint: true });
  for (const scenario of ['names', 'bom', 'denied', 'metadata', 'type', 'symlink', 'device', 'depth', 'entries', 'scan-denied', 'scan-limit', 'retained']) {
    const virtual = p => p.startsWith(linked + '/0'); f.mock(record(f.repo) + record(linked)); f.track((p, ...args) => {
      if (scenario === 'entries' && dirname(p) === linked) return template;
      if (virtual(p)) { const stat = f.probe(linked, ...args); if (scenario === 'device') stat.dev += 1n; return stat; }
      if (p === files[0] && scenario === 'denied' || p === hunts && scenario === 'scan-denied') denied();
      const stat = f.probe(p, ...args), fault = { metadata: { blocks: undefined }, type: { isFile: () => false } };
      if (p === files[0]) Object.assign(stat, fault[scenario]);
      if (p === linked && scenario === 'symlink') Object.assign(stat, { isDirectory: () => false, isSymbolicLink: () => true }); return stat; });
    const { opened, busy } = streams(f, p => {
      if (scenario === 'names') return p === hunts ? [bad, replacement, bom, 'name'].values() : p === linked ? [bad, bom, 'name'].values() : null;
      if (scenario === 'retained' && retained.includes(p)) return names(8192);
      if (scenario === 'scan-limit' && p === hunts) return names(8193);
      if (scenario === 'entries' && p === linked) return names(1_000_000);
      if (p === linked && ['depth', 'device'].includes(scenario) || scenario === 'depth' && virtual(p)) return names(1); return null; });
    const r = inventory(f.repo), item = row(r, linked); assert.deepEqual([busy.size, row(r, kit)?.kind, row(r, f.clone)?.kind], [0, 'installation', 'clone']);
    assert.ok(!JSON.stringify(r, (_, v) => typeof v === 'bigint' ? String(v) : v).includes(sentinel));
    if (scenario === 'names') {
      gap(r, 'hunts', 'scan-name-invalid', hunts); gap(r, 'size', 'size-name-invalid', linked);
      assert.deepEqual(size(item), [null, 'unavailable']); assert.ok(huntPaths.every(p => row(r, p)) && !f.probes.some(p => basename(p) === replacement + 'x'));
    } else if (scenario === 'bom') assert.deepEqual([r.incomplete, item.bytes], [false, [linked, join(linked, '.git'), ...files].reduce((sum, p) => sum + blocks(f, p) * 512n, 0n)]);
    else if (scenario.startsWith('scan-')) gap(r, 'hunts', scenario === 'scan-limit' ? scenario : 'scan-unavailable', hunts);
    else if (scenario === 'retained') { gap(r, 'retained-admin', 'scan-limit'); assert.ok(row(r, huntPaths[0])); }
    else { const reason = ['depth', 'entries'].includes(scenario) ? 'limit' : ['symlink', 'device'].includes(scenario) ? 'unsafe' : 'unavailable';
      assert.deepEqual(size(item), [null, reason]); gap(r, 'size', 'size-' + reason, linked); if (scenario === 'device') assert.ok(!opened.has(join(linked, '0'))); } } }));
await test('only kit names are probed during installation discovery in both admin layouts', () => fixture(f => {
  const ignored = [], expected = [f.clone];
  for (const base of [f.common, join(f.common, 'worktrees/retained')]) {
    const dev = dir(join(base, 'harness-dev'));
    expected.push(dir(join(dev, 'kit-real')), dir(join(dev, 'native-runs/real')));
    const alias = join(dev, 'other');
    fs.symlinkSync(f.clone, alias);
    ignored.push(alias, put(join(dev, 'unrelated'), ''));
  }
  f.mock();
  f.track((path, ...args) => ignored.includes(path) && basename(path) === 'unrelated' ? denied() : f.probe(path, ...args), pathProbes);
  const result = inventory(f.repo);
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(paths(result), expected.sort());
  assert.ok(!f.probes.some(path => ignored.includes(path)));
}));
await test('inventory refuses linked discovery paths and markers without visiting targets', () => fixture(f => {
  const target = dir(join(f.root, 'outside')), linked = join(f.root, 'linked');
  const aliases = [
    ['hunts', 'bughunt/key'], ['hunts', 'bughunt/other/tree'],
    ['common-admin', 'harness-dev/kit-link'], ['common-admin', 'harness-dev/native-runs/run'],
    ['retained-admin', 'worktrees/alias'], ['retained-admin', 'worktrees/a/harness-dev'],
    ['retained-admin', 'worktrees/b/harness-dev/kit-alias'], ['retained-admin', 'worktrees/b/harness-dev/native-runs'],
  ].map(([scope, name]) => [scope, join(f.common, name)]);
  aliases.push(['clones', join(f.clones, 'alias')]);
  const marker = dir(join(f.clones, 'marker')), bare = dir(join(f.clones, 'bare'));
  dir(join(bare, 'objects'));
  const links = [...aliases.map(([, path]) => path), linked, join(marker, '.git'), join(bare, 'HEAD')];
  for (const path of links) { dir(dirname(path)); fs.symlinkSync(target, path); }
  f.mock(record(f.repo) + record(linked));
  f.track(undefined, pathProbes);
  const result = inventory(f.repo);
  for (const [scope, path] of aliases) gap(result, scope, 'scan-unsafe', path);
  for (const path of [marker, bare]) gap(result, 'clones', 'marker-uncertain', path);
  gap(result, 'worktrees', 'registration-unavailable', f.repo);
  assert.ok(!row(result, linked));
  assert.ok(!f.probes.some(p => p === target || links.some(link => p.startsWith(link + '/'))));
  assert.ok(row(result, f.clone));
}));
await test('kit filtering reads names without constructing Dirents or probing unrelated metadata', () => fixture(f => {
  const dev = dir(join(f.common, 'harness-dev')), kit = dir(join(dev, 'kit-real'));
  put(join(dev, 'unrelated'), '');
  f.mock();
  f.patch(fs, 'opendirSync', (p, opts) => p === dev ? denied() : f.read(p, opts));
  const result = inventory(f.repo);
  assert.deepEqual(result.diagnostics, []);
  assert.equal(row(result, kit).kind, 'installation');
}));
await test('partial scans retain earlier entries and report undecodable or inaccessible items', () => fixture(f => {
  const runs = dir(join(f.common, 'harness-dev/native-runs')), good = dir(join(runs, 'good'));
  const unreadable = dir(join(runs, 'unreadable')), lost = join(runs, 'lost');
  const listing = function* () {
    yield 'good'; yield 'unreadable'; yield 'lost'; yield Buffer.from([255]); yield Buffer.from([254]); denied();
  };
  f.mock();
  f.track((p, ...args) => p === unreadable ? denied() : f.probe(p, ...args));
  streams(f, p => p === runs ? listing() : null);
  const result = inventory(f.repo);
  gap(result, 'common-admin', 'scan-unavailable', runs);
  assert.equal(row(result, good)?.kind, 'run');
  for (const p of [unreadable, lost]) assert.deepEqual(size(row(result, p)), [null, 'scan-unavailable']);
  const invalid = result.items.filter(item => item.sizeReason === 'scan-name-invalid');
  assert.equal(new Set(invalid.map(item => item.path)).size, 2);
  assert.ok(invalid.every(item => item.bytes === null && item.displayOnly && !f.probes.includes(item.path)));
}));
await test('changed directory metadata invalidates the total after later siblings are scanned', () => fixture(f => {
  const linked = dir(join(f.root, 'linked')), first = dir(join(linked, 'a')), second = dir(join(linked, 'b'));
  registered(f, linked);
  let later = false;
  f.mock(record(f.repo) + record(linked));
  streams(f, p => p === linked ? ['a', 'b'].values() : null);
  f.track((p, ...args) => {
    const stat = f.probe(p, ...args);
    if (p === second) later = true;
    if (p === first && later && args[0]?.bigint) stat.ctimeNs++;
    return stat;
  });
  const result = inventory(f.repo);
  assert.deepEqual(size(row(result, linked)), [null, 'changed']);
  gap(result, 'size', 'size-changed', linked);
}));
await test('porcelain bytes preserve lock and prune flags, with display-only invalid paths', () => fixture(f => {
  const hunt = dir(join(f.common, 'bughunt/k/tree')), linked = dir(join(f.root, 'café'));
  registered(f, hunt); registered(f, linked, 'other');
  const locked = record(hunt, 'detached', '\0locked x'), prunable = record(linked, 'detached', '\0prunable x');
  const binary = s => Buffer.from(s.replace(' x\0', ' é\0'), 'latin1');
  const rows = Buffer.concat([Buffer.from(record(f.repo)), binary(locked), Buffer.from(prunable.split(' x')[0]), Buffer.from([32, 255, 0, 0])]);
  f.mock(rows);
  const result = inventory(f.repo);
  assert.deepEqual(result.diagnostics, []);
  assert.equal(row(result, hunt).locked, true);
  assert.equal(row(result, linked).prunable, true);
  f.track(undefined, pathProbes);
  f.mock(Buffer.concat([rows, binary(record(f.root + '/é'))]));
  const partial = inventory(f.repo), unknown = partial.items.find(item => item.displayOnly);
  assert.ok(partial.incomplete && unknown && unknown.bytes === null);
  assert.ok(!f.probes.includes(unknown.path) && !f.probes.includes(f.root + '/�'));
}));
await test('literal newlines in gitfile targets preserve checkout and clone inventory', () => fixture(f => {
  const repo = dir(join(f.root, 'project\narchive')), linked = join(f.root, 'linked');
  const git = (...args) => cp.execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=f@example.invalid', ...args], { env: f.gitEnv });
  git('init', '-q', '--template='); git('commit', '--allow-empty', '-qm', 'fixture');
  git('worktree', 'add', '-q', '--detach', linked);
  const kit = dir(join(repo, '.git/harness-dev/kit-real'));
  const clone = dirname(put(join(f.clones, 'other/.git'), fs.readFileSync(join(linked, '.git'))));
  const result = inventory(linked);
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result, inventory(repo));
  assert.equal(row(result, kit).kind, 'installation');
  assert.equal(row(result, clone).reason, 'report-only-clone');
}));
await test('failed source reads remain visible beside intact sources and filtered kit names', () => fixture(f => {
  const dev = dir(join(f.common, 'harness-dev')), kit = dir(join(dev, 'kit-ok'));
  const runs = dir(join(dev, 'native-runs')), unrelated = Buffer.from([255]);
  f.mock();
  streams(f, path => {
    if (path === dev) return [unrelated, 'kit-ok', Buffer.concat([Buffer.from('kit-'), unrelated])].values();
    if (path === runs) denied();
    return null;
  });
  const result = inventory(f.repo);
  assert.deepEqual(size(row(result, runs)), [null, 'scan-unavailable']);
  assert.equal(row(result, kit).kind, 'installation');
  assert.equal(result.items.filter(item => item.sizeReason === 'scan-name-invalid').length, 1);
  assert.ok(row(result, f.clone));
}));

function registered(f, path, id = 'linked') {
  const admin = join(f.common, 'worktrees', id);
  put(join(path, '.git'), 'gitdir: ' + admin + '\n');
  put(join(admin, 'commondir'), '../..\n');
  put(join(admin, 'gitdir'), join(path, '.git') + '\n');
  return path;
}
await test('uncertain inventory never walks unverified paths', async () => {
  for (const [shape, reason] of [
    ['reftable', 'reftable'], ['bare', 'marker-uncertain'], ['stale', 'checkout-mismatch'],
    ['wrong-backlink', 'checkout-mismatch'], ['foreign-head', 'nonlocal-head'], ['changed', 'changed'],
    ['foreign', 'checkout-mismatch'], ['partial', 'listing-incomplete'], ['unregistered', 'registration-missing'],
  ]) await fixture(f => {
    let target = dir(join(f.root, 'stale')), listing = record(f.repo), overrides = [];
    const hunt = dir(join(f.common, 'bughunt/k/tree'));
    if (['reftable', 'bare'].includes(shape)) {
      target = dir(join(f.clones, 'bare'));
      dir(join(target, 'objects'));
      if (shape === 'reftable') put(join(target, 'HEAD'), 'ref: refs/heads/.invalid\n');
    } else if (shape === 'foreign') {
      target = f.repo;
      listing = record(f.root);
    } else if (shape === 'changed') {
      target = f.clone;
      let classified = false;
      f.track((p, ...args) => {
        const s = f.probe(p, ...args);
        if (p === join(target, '.git')) classified = true;
        if (p === target && classified) s.ino = typeof s.ino === 'bigint' ? 99n : 99;
        return s;
      });
    } else if (['partial', 'unregistered'].includes(shape)) {
      target = hunt;
      if (shape === 'partial') overrides[2] = reply(listing, { status: 1 });
    } else {
      if (shape !== 'stale') registered(f, target);
      if (shape === 'wrong-backlink') put(join(f.common, 'worktrees/linked/gitdir'), '/different/.git\n');
      listing += record(target, shape === 'foreign-head' ? 'branch refs/remotes/origin/main' : 'detached', '\0locked');
    }
    f.mock(listing, overrides);
    const { opened } = streams(f, () => null), r = inventory(f.repo), item = row(r, target);
    assert.deepEqual([item?.uncertain, item?.bytes, item?.sizeReason, opened.has(target)], [true, null, reason, false], shape);
    if (shape === 'foreign') assert.ok(!row(r, hunt) && row(r, f.clone));
    if (shape === 'foreign-head') assert.equal(item.locked, true);
    if (shape === 'partial') assert.deepEqual([item.registered, item.locked, item.prunable], [null, null, null]);
    if (shape === 'unregistered') assert.equal(item.registered, false);
  });
});
await test('discovery stops the directory reader at the first excess entry', () => fixture(f => {
  let count = 0;
  f.mock();
  const { busy } = streams(f, p => p === f.clones ? (function* () {
    while (++count <= 9000) yield 'skip';
  })() : null);
  f.patch(fs, 'readdirSync', denied);
  gap(inventory(f.repo), 'clones', 'scan-limit');
  assert.equal(count, 8193); assert.equal(busy.size, 0);
}));

await test('a changed directory source contributes no discovered names', () => fixture(f => {
  const runs = dir(join(f.common, 'harness-dev/native-runs')), run = dir(join(runs, 'ordinary'));
  f.mock();
  let read = false;
  streams(f, p => p === runs ? (function* () { yield basename(run); read = true; })() : null);
  f.track((p, ...args) => {
    const stat = f.probe(p, ...args);
    if (p === runs && read) stat.ino = args[0]?.bigint ? 99n : 99;
    return stat;
  });
  const result = inventory(f.repo);
  gap(result, 'common-admin', 'scan-changed', runs);
  assert.ok(!row(result, run) && row(result, f.clone));
}));

await test('worktree registration changes invalidate size and flags', () => fixture(f => {
  const linked = registered(f, dir(join(f.root, 'linked')));
  const initial = record(f.repo) + record(linked, 'detached', '\0prunable');
  f.mock(initial, [,,, reply(record(f.repo) + record(linked))]);
  const result = inventory(f.repo);
  gap(result, 'worktrees', 'listing-changed', f.repo);
  assert.deepEqual([row(result, linked).locked, row(result, linked).prunable, ...size(row(result, linked))],
    [null, null, null, 'listing-changed']);
}));

await test('nonordinary worktree registration markers prevent Git listing', () => fixture(f => {
  const admin = dir(join(f.common, 'worktrees/linked'));
  fs.symlinkSync(join(f.root, 'absent'), join(admin, 'gitdir'));
  f.mock();
  const result = inventory(f.repo);
  gap(result, 'worktrees', 'registration-unavailable', f.repo);
  assert.equal(f.calls.length, 2);
  assert.ok(row(result, f.clone));
}));

await test('kit reader preserves complete names received before a timeout', () => fixture(f => {
  const dev = dir(join(f.common, 'harness-dev')), kit = dir(join(dev, 'kit-ordinary'));
  f.mock();
  f.patch(cp, 'execFileSync', (file, args, opts) => {
    if (file !== 'python3' || args.at(-2) !== dev) return f.execute(file, args, opts);
    const stdout = args.includes('-ISu') ? Buffer.from(basename(kit) + '\0kit-partial') : Buffer.alloc(0);
    throw Object.assign(Error('reader timeout'), { code: 'ETIMEDOUT', stdout });
  });
  const result = inventory(f.repo);
  gap(result, 'common-admin', 'scan-unavailable', dev);
  assert.equal(row(result, kit)?.kind, 'installation');
}));

const usage = 'Usage: pandastack gc --repo ABS [--clones-root ABS] [--apply]';
const cli = fileURLToPath(new URL('../scripts/pandastack.mjs', import.meta.url));
await test('gc executable reports the selected clone root in either order without changing fixtures', () => fixture(f => {
  cp.execFileSync('git', ['-C', f.repo, 'init', '-q', '--template='], { env: f.gitEnv });
  const root = dir(join(f.root, 'override')), path = dirname(dir(join(root, 'KEEP "\n\u001b\u0085\u2028/.git')));
  const before = snapshot(f.root), repo = ['--repo', f.repo], clones = ['--clones-root', root];
  const run = (...args) => cp.spawnSync(process.execPath, [cli, 'gc', ...args],
    { encoding: 'utf8', env: f.gitEnv, timeout: 10000 });
  for (const [args, expected] of [[repo, f.clone], [[...repo, ...clones], path], [[...clones, ...repo], path]]) {
    const r = run(...args), bytes = (blocks(f, expected) + blocks(f, join(expected, '.git'))) * 512n;
    const label = JSON.stringify(expected).replace('\u0085', '\\u0085').replace('\u2028', '\\u2028');
    assert.deepEqual([r.status, r.stderr, r.stdout], [0, '', 'KEEP clone bytes=' + bytes + ' ' + label + ' report-only-clone\n']);
  }
  const rejected = run(...repo, '--apply', '--apply');
  assert.deepEqual([rejected.status, rejected.stdout, rejected.stderr], [1, '', usage + '\n']);
  const absent = run(...repo, '--clones-root', join(root, 'absent'));
  assert.equal(absent.status, 2); assert.match(absent.stderr, /^GC_INCOMPLETE clones .* root-unavailable\n$/);
  assert.deepEqual(snapshot(f.root), before);
}));
async function report(args, options = {}) {
  const { gcMain } = await import('../scripts/gc.mjs');
  const out = [], err = [];
  const write = (fd, bytes) => {
    (fd === 1 ? out : err).push(bytes.toString().replace(/\n$/, ''));
    return bytes.length;
  };
  return { status: await gcMain(args, { write, ...options }), out, err };
}
await test('gc validates the complete argument list before discovery and preserves legacy dispatch', async () => {
  const repo = ['--repo', '/repo'], clones = ['--clones-root', '/other'];
  let calls = 0;
  for (const args of [[], clones, ['--repo'], ['--repo', 'relative'], ['--repo', '/a/../b'], ['--repo', '/a\0b'],
    [...repo, ...repo], [...repo, ...clones, ...clones], [...repo, '--clones-root'], [...repo, '--clones-root', '.'],
    ['--apply'], [...repo, '--apply', '--apply'], ['--repo', '--apply', '/repo'], [...repo, '--apply', 'extra'], [...repo, 'extra'], [...repo, '--unknown', '/x']]) {
    assert.deepEqual(await report(args, { inventory: () => calls++ }), { status: 1, out: [], err: [usage] });
  }
  assert.equal(calls, 0);
  for (const [command, message] of [['doctor', /^Usage: pandastack doctor /], ['decision', /INVALID_DECISION/]]) {
    const result = cp.spawnSync(process.execPath, [cli, command], { encoding: 'utf8' });
    assert.equal(result.status, 1); assert.match(result.stderr, message);
  }
});
const huntItem = { kind: 'hunt', registered: true, locked: false, prunable: false, key: 'h', path: '/common/bughunt/h/tree', bytes: 256n, reason: 'report-only-hunt' };
const sample = (...items) => ({ items, diagnostics: [], incomplete: false });
await test('preview requires matching Linux proof and IDLE, and masks raw failure text', async () => {
  const candidate = { status: 'CANDIDATE', path: huntItem.path }, idle = { status: 'IDLE' };
  const keep = reason => ({ status: 'KEEP', reason });
  for (const [platform, tree, activity, reason] of [
    ['linux', candidate, idle, 'verified-idle'], ['darwin', candidate, idle, 'verified-idle'],
    ['win32', candidate, keep('process-visibility'), 'process-visibility'], ['linux', candidate, keep('recent-hunt'), 'recent-hunt'],
    ['linux', candidate, keep(sentinel), 'activity-unavailable'], ['linux', candidate, null, 'activity-unavailable'],
    ['linux', keep('Git proof failed for for-each-ref'), null, 'git-proof-for-each-ref'],
    ['linux', keep('Intake identity mismatch'), null, 'intake-identity-mismatch'],
    ['linux', keep(sentinel), null, 'tree-proof-unavailable'], ['linux', null, null, 'tree-proof-unavailable'],
    ['linux', { ...candidate, path: '/other' }, null, 'candidate-path-mismatch'],
  ]) {
    const calls = [];
    const result = await report(['--repo', '/repo'], { platform, recordedRoot: () => '/repo', inventory: () => sample(huntItem),
      inspectHuntTree(...args) { calls.push(args); return tree ?? denied(); },
      inspectHuntQuiet(...args) { calls.push(args); return activity ?? denied(); } });
    const action = reason === 'verified-idle' ? 'WOULD_REMOVE' : 'KEEP';
    assert.deepEqual(result, { status: 0, err: [], out: [action + ' hunt bytes=256 "' + huntItem.path + '" ' + reason] });
    const expectedCalls = [['/repo', 'h']];
    if (tree === candidate) expectedCalls.push([candidate, undefined, platform, undefined]);
    if (reason === 'verified-idle') expectedCalls.push(['/repo', 'h']);
    assert.deepEqual(calls, expectedCalls);
  }
});
await test('gc reports all partial and retained rows without probing labels or previewing early', async () => {
  const items = ['source', 'hunt-state', 'admin', 'hunt'].map(kind => ({
    kind, displayOnly: true, bytes: null, path: '/bad\n' + kind, reason: 'scan-name-invalid', sizeReason: 'scan-name-invalid',
  }));
  const retained = ['installation', 'run', 'clone', 'worktree'].map(kind => ({
    kind, path: '/' + kind, reason: 'report-only-' + kind, bytes: 0n,
  }));
  Object.assign(retained[3], { locked: true, prunable: true, bytes: null, sizeReason: 'missing' });
  const changed = { ...huntItem, bytes: null, sizeReason: 'changed' };
  const locked = { ...huntItem, locked: true }, prunable = { ...huntItem, prunable: true };
  const data = sample(huntItem, ...retained, locked, prunable, changed, ...items);
  data.incomplete = true;
  data.diagnostics.push({ scope: 'size', path: '/bad\npath', code: 'size-changed' }, { scope: 'repo', path: null, code: 'root-invalid' });
  let calls = 0;
  const result = await report(['--repo', '/repo'], { inventory: () => data, platform: 'linux',
    inspectHuntTree() { calls++; return { status: 'CANDIDATE', path: huntItem.path }; }, inspectHuntQuiet: () => ({ status: 'IDLE' }) });
  assert.equal(result.status, 2); assert.equal(result.out.length, data.items.length);
  assert.deepEqual(result.err, ['GC_INCOMPLETE size "/bad\\npath" size-changed', 'GC_INCOMPLETE repo null root-invalid']);
  assert.ok(result.out.every(line => line.startsWith('KEEP ') && !line.includes('\n')));
  assert.match(result.out[0], /inventory-incomplete$/); assert.match(result.out[4], /locked.*prunable.*missing/);
  assert.match(result.out[5], /locked/); assert.match(result.out[6], /prunable/); assert.match(result.out[7], /size-changed/);
  assert.ok(result.out.slice(-4).every(line => line.includes('bytes=unknown') && line.endsWith('scan-name-invalid display-only')));
  assert.equal(calls, 0);
  for (const item of [...items, ...retained, changed, locked, prunable]) {
    const single = await report(['--repo', '/repo'], { inventory: () => sample(item), inspectHuntTree: () => calls++ });
    assert.match(single.out[0], /^KEEP /);
  }
  assert.equal(calls, 0);
});
await test('gc retains an orphan hunt and every sibling when a later source fails', () => fixture(async f => {
  const tree = dir(join(f.common, 'bughunt/orphan/tree')), kit = dir(join(f.common, 'harness-dev/kit-ok'));
  const args = ['--repo', f.repo], before = snapshot(f.root);
  f.mock();
  const result = await report(args);
  assert.deepEqual([result.status, result.err, result.out.length], [0, [], 3]);
  assert.ok(result.out.some(line => line.startsWith('KEEP hunt ') && line.includes(JSON.stringify(tree)) && line.includes('registration-missing')));
  assert.ok(result.out.some(line => line.startsWith('KEEP installation ') && line.includes(JSON.stringify(kit))));
  f.mock();
  const missing = join(f.root, 'missing');
  const partial = await report([...args, '--clones-root', missing]);
  assert.deepEqual(partial.err, ['GC_INCOMPLETE clones ' + JSON.stringify(missing) + ' root-unavailable']);
  assert.equal(partial.status, 2); assert.equal(partial.out.length, 2);
  assert.ok(partial.out.some(line => line.includes('registration-missing')));
  assert.ok(partial.out.every(line => line.startsWith('KEEP ')));
  assert.deepEqual(snapshot(f.root), before);
  assert.deepEqual(await report(args, { inventory: denied }), {
    status: 2, out: [], err: ['GC_INCOMPLETE inventory null inventory-unavailable'],
  });
}));

await test('all report streams escape bidirectional controls and still round trip', async () => {
  const path = '/\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069';
  const data = sample({ kind: 'clone', reason: 'report-only-clone', path, bytes: 2n });
  data.diagnostics.push({ scope: 'clones', path, code: 'scan-unsafe' }); data.incomplete = true;
  const r = await report(['--repo', '/repo'], { inventory: () => data });
  for (const line of [...r.out, ...r.err]) {
    assert.doesNotMatch(line, /\p{Bidi_Control}/u);
    assert.equal(JSON.parse(line.match(/".*"/)[0]), path);
  }
});
await test('failed and short writes on either stream cannot silently lose the report', async () => {
  const data = sample({ kind: 'clone', reason: 'report-only-clone', path: '/日本', bytes: 1n });
  for (const failure of [1, 2, 0]) {
    const chunks = [[], [], []];
    const write = (fd, bytes) => {
      if (fd === failure) denied();
      chunks[fd].push(bytes.subarray(0, 2));
      return Math.min(2, bytes.length);
    };
    const result = await report(['--repo', '/repo'], { inventory: () => data, write });
    if (failure === 1) {
      assert.notEqual(result.status, 0);
      assert.match(Buffer.concat(chunks[2]).toString(), /output-unavailable/);
    } else {
      assert.equal(result.status, 0);
      assert.equal(Buffer.concat(chunks[1]).toString(), 'KEEP clone bytes=1 "/日本" report-only-clone\n');
    }
    if (failure === 2) assert.notEqual((await report([], { write })).status, 0);
  }
});
await test('primary and linked selections use only the registered intake owner for proof', () => fixture(async f => {
  const git = (...args) => cp.execFileSync('git', ['-C', f.repo, '-c', 'user.name=Fixture', '-c', 'user.email=f@example.invalid', ...args], { env: f.gitEnv });
  git('init', '-q', '--template='); git('commit', '--allow-empty', '-qm', 'fixture');
  const other = join(f.root, 'other'), state = join(f.common, 'bughunt/test'), tree = join(state, 'tree');
  for (const path of [other, tree]) git('worktree', 'add', '-q', '--detach', path);
  fs.rmSync(f.clones, { recursive: true });
  for (const owner of [f.repo, other, join(f.root, 'untrusted')]) {
    put(join(state, 'intake.json'), JSON.stringify({ repo: owner }));
    const calls = [], options = { platform: 'linux',
      inspectHuntTree(repo) { calls.push(repo); return { status: 'CANDIDATE', path: tree }; },
      inspectHuntQuiet({ path }) { calls.push(path); return { status: 'IDLE' }; } };
    const expected = await report(['--repo', f.repo], options);
    for (const root of [[], ['--clones-root', f.clones], ['--clones-root', f.clones + '/']]) {
      assert.deepEqual(await report(['--repo', other, ...root], options), expected);
    }
    const eligible = owner === f.repo || owner === other;
    assert.deepEqual(calls, eligible ? Array(4).fill([owner, tree, owner]).flat() : []);
    assert.equal(expected.out.some(line => line.startsWith('WOULD_REMOVE hunt ')), eligible);
  }
}));

await test('preview retains a hunt when its proof changes after activity clears', async () => {
  const candidate = {
    status: 'CANDIDATE', path: huntItem.path, adminDir: '/common/worktrees/h',
    head: 'a'.repeat(40), latestRun: { head: 'a'.repeat(40), at: '2026-01-01T00:00:00Z' },
  };
  for (const [current, reason] of [
    [{ status: 'KEEP', reason: 'Checkout registration mismatch' }, 'checkout-registration-mismatch'],
    [{ ...candidate, adminDir: '/common/worktrees/replacement' }, 'candidate-changed'],
    [{ ...candidate, latestRun: { ...candidate.latestRun, at: '2026-02-01T00:00:00Z' } }, 'candidate-changed'],
  ]) {
    const order = [];
    const result = await report(['--repo', '/repo'], {
      inventory: () => sample(huntItem), platform: 'linux', recordedRoot: () => '/repo',
      inspectHuntTree() { order.push('proof'); return order.length === 1 ? candidate : current; },
      inspectHuntQuiet() { order.push('activity'); return { status: 'IDLE' }; },
    });
    assert.deepEqual(result, { status: 0, err: [], out: [`KEEP hunt bytes=256 "${huntItem.path}" ${reason}`] });
    assert.deepEqual(order, ['proof', 'activity', 'proof']);
  }
});

await test('explicit default clone root accepts a trailing separator in HOME', () => fixture(f => {
  process.env.HOME = f.home + '/';
  f.mock();
  const result = inventory(f.repo, f.clones);
  assert.equal(result.incomplete, false);
  assert.equal(row(result, f.clone)?.kind, 'clone');
}));

await test('preview rechecks repository lock after the final proof', () => fixture(async f => {
  const path = join(f.common, 'bughunt/h/tree'), candidate = { status: 'CANDIDATE', path };
  const lock = join(f.common, 'native-hunt.lock');
  let checks = 0;
  const result = await report(['--repo', f.repo], {
    inventory: () => sample({ ...huntItem, path }), platform: 'linux', recordedRoot: () => f.repo,
    inspectHuntTree() {
      if (++checks === 2) fs.mkdirSync(lock);
      return candidate;
    },
    inspectHuntQuiet: () => ({ status: 'IDLE' }),
  });
  assert.equal(checks, 2);
  assert.deepEqual(result, { status: 0, err: [], out: [`KEEP hunt bytes=256 ${JSON.stringify(path)} hunt-lock`] });
}));
