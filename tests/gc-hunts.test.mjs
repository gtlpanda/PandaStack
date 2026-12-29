// pandastack gc on real finished hunts, in throwaway repositories.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test as nodeTest } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test as workflowTest } from '../scripts/workflow-harness.mjs';
import { emptyLedger, saveRun, writeLedger } from '../core/skills/findings/findings.mjs';
import { huntLocks } from '../graphs/hunt/skills/bughunt/activity.mjs';
import { inspectHuntTree } from '../graphs/hunt/skills/bughunt/tree-proof.mjs';
import { gcMain } from '../scripts/gc.mjs';
const test = pathToFileURL(process.argv[1] ?? '/').href === import.meta.url ? nodeTest : workflowTest;
const DAY = 24 * 60 * 60 * 1000, tomorrow = () => Date.now() + DAY + 60_000;
const put = (path, data) => { fs.mkdirSync(dirname(path), { recursive: true }); fs.writeFileSync(path, data); };
const env = { PATH: process.env.PATH, TMPDIR: '/tmp', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };

async function fixture(work, files = {}, name = 'repo') {
  const root = fs.mkdtempSync(join(fs.realpathSync(os.tmpdir()), 'gc-hunts-')), repo = join(root, name), clones = join(root, 'clones');
  const git = (...args) => cp.execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=f@example.invalid', ...args], { env, encoding: 'utf8' }).trim();
  try {
    fs.mkdirSync(repo); fs.mkdirSync(clones);
    git('init', '-qb', 'main'); put(join(repo, '.gitignore'), 'ignored\n'); git('add', '.'); git('commit', '-qm', 'base');
    git('checkout', '-qb', 'topic'); for (const [name, data] of Object.entries({ 'docs/file': 'reviewed', ...files })) put(join(repo, name), data); git('add', '.'); git('commit', '-qm', 'topic');
    git('checkout', '-q', 'main');
    const head = git('rev-parse', 'topic'), common = join(repo, '.git');
    // As a hunt run from Claude Code leaves it: no report.md, and a head that is not merged.
    function hunt(key, result = {}) {
      const state = join(common, 'bughunt', key), tree = join(state, 'tree');
      git('worktree', 'add', '-q', '--detach', tree, head);
      const intake = { version: 1, key, repo, stateDir: state, tree, target: { dirty: false, head, base: 'origin/main', mergeBase: git('rev-parse', 'main') } };
      put(join(state, 'intake.json'), JSON.stringify(intake)); put(join(state, 'evidence/logs/F1.log'), 'failed as reported');
      writeLedger(join(state, 'ledger.json'), saveRun(emptyLedger(key), intake, { status: 'done', findings: [], reason: 'no findings', ...result }, '2026-01-01T00:00:00Z'));
      return { key, state, tree, admin: fs.readFileSync(join(tree, '.git'), 'utf8').trim().slice(8) };
    }
    async function gc(options = {}, ...flags) {
      const out = ['', '', ''];
      const status = await gcMain(['--repo', repo, '--clones-root', clones, ...flags], { now: tomorrow, ...options,
        write: (fd, bytes) => { out[fd] += bytes; return bytes.length; } });
      const rows = Object.fromEntries(out[1].split('\n').filter(line => / hunt /.test(line)).map(line => {
        const [, action, path, reason] = /^(\S+) hunt \S+ ("[^"]*") (.*)$/.exec(line);
        return [JSON.parse(path).split('/').at(-2), action + ' ' + reason];
      }));
      return { status, rows, err: out[2] };
    }
    return await work({ root, repo, clones, common, git, head, hunt, gc });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
const removed = 'REMOVED removed';
const ready = 'WOULD_REMOVE verified-idle';

await test('a finished hunt is offered only after a quiet day, whichever of its records changed last', () => fixture(async f => {
  const h = f.hunt('quiet');
  assert.deepEqual(await f.gc({ now: undefined }), { status: 0, rows: { quiet: 'KEEP recent-hunt' }, err: '' });
  assert.deepEqual(await f.gc(), { status: 0, rows: { quiet: ready }, err: '' });
  for (const path of [join(h.state, 'intake.json'), join(h.state, 'evidence/logs/F1.log'), join(h.admin, 'index')]) {
    await new Promise(done => setTimeout(done, 20));
    fs.utimesSync(path, 1, 1); // An old modification time does not hide the change.
    const changed = fs.lstatSync(path).ctimeMs;
    assert.equal((await f.gc({ now: () => changed + DAY - 1 })).rows.quiet, 'KEEP recent-hunt', path);
    assert.equal((await f.gc({ now: () => changed + DAY })).rows.quiet, ready, path);
  }
  await new Promise(done => setTimeout(done, 20)); fs.rmSync(join(h.state, 'evidence'), { recursive: true }); // A deleted record is a change too.
  const deleted = fs.lstatSync(h.state).ctimeMs;
  assert.equal((await f.gc({ now: () => deleted + DAY - 1 })).rows.quiet, 'KEEP recent-hunt'); assert.equal((await f.gc({ now: () => deleted + DAY })).rows.quiet, ready);
  assert.equal((await f.gc({ now: () => NaN })).rows.quiet, 'KEEP recent-hunt');
}));
await test('a process working inside the checkout keeps it, one beside it does not', () => fixture(async f => {
  const h = f.hunt('busy');
  for (const [cwd, expected] of [[join(h.tree, 'docs'), 'KEEP process-active'], [h.state, ready]]) {
    const child = cp.spawn('sleep', ['60'], { cwd, stdio: 'ignore' });
    try { await new Promise(done => child.once('spawn', done)); assert.equal((await f.gc()).rows.busy, expected); }
    finally { const closed = new Promise(done => child.once('close', done)); child.kill('SIGKILL'); await closed; }
  }
}));
// Feeds each platform's reader captured output, so both are tested on any system.
async function withFolders(listing, work) {
  const original = { spawn: cp.spawnSync, lstat: fs.lstatSync, readdir: fs.readdirSync, readlink: fs.readlinkSync }, calls = [];
  cp.spawnSync = (command, ...rest) => { if (!command.endsWith('lsof')) return original.spawn(command, ...rest); calls.push([command, rest[0]]); return listing; };
  fs.lstatSync = (path, ...rest) => original.lstat(path === '/proc' ? '/' : path, ...rest); // macOS has no /proc folder.
  fs.readdirSync = (path, ...rest) => path === '/proc' ? Object.keys(listing) : original.readdir(path, ...rest);
  fs.readlinkSync = (path, ...rest) => {
    const pid = /^\/proc\/(\d+)\/cwd$/.exec(path)?.[1]; if (!pid) return original.readlink(path, ...rest);
    if (!listing[pid]) throw Object.assign(new Error('denied'), { code: 'EACCES' }); return listing[pid];
  };
  syncBuiltinESMExports();
  try { return await work(calls); }
  finally { Object.assign(fs, { lstatSync: original.lstat, readdirSync: original.readdir, readlinkSync: original.readlink }); cp.spawnSync = original.spawn; syncBuiltinESMExports(); }
}
const lsof = (stdout, patch) => ({ status: 0, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0), ...patch });
await test('both platform readers find a working process, and an uncertain listing keeps the hunt', () => fixture(async f => {
  const { tree, state } = f.hunt('one'), self = process.pid, blind = 'KEEP process-visibility', busy = 'KEEP process-active';
  const own = `p${self}\nfcwd\nn/\n`;
  for (const [platform, listing, expected] of [
    ['linux', { [self]: '/', 77: tree + '/docs', self: '/' }, busy], ['linux', { [self]: '/', 77: null, 78: state, 79: tree + '-other' }, ready],
    ['linux', { 77: '/' }, blind], ['linux', {}, blind],
    ['darwin', lsof(own + `p77\nfcwd\nn${tree}/docs\n`), busy], ['darwin', lsof(`p${self}\nn/\np77\nn${tree}\n`), busy],
    ['darwin', lsof(own + `p77\nfcwd\nn/System/Volumes/Data${tree}\n`), busy], ['darwin', lsof(own + `p77\nfcwd\nn${state}\np78\nfcwd\nn${tree}-other\n`), ready],
    ['darwin', lsof(own + `p77\nfcwd\nn${tree.toUpperCase()}\n`), busy], ['linux', { [self]: '/', 77: tree.toUpperCase() }, ready],
    ['darwin', lsof('p77\nfcwd\nn/\n'), blind], ['darwin', lsof(''), blind], ['darwin', lsof(own + `p77\nfcwd\nn${tree.slice(0, -4)}`), blind], ['darwin', lsof(own + 'lsof: unexpected\n'), blind],
    ['darwin', lsof(own, { status: 1 }), blind], ['darwin', lsof(own, { error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }) }), blind],
    ['darwin', { status: null, stdout: null, stderr: null, error: Object.assign(new Error('missing'), { code: 'ENOENT' }) }, blind], ['win32', {}, blind],
  ]) await withFolders(listing, async calls => {
    assert.equal((await f.gc({ platform })).rows.one, expected, platform + ' ' + String(listing.stdout ?? JSON.stringify(listing)));
    if (platform === 'darwin') assert.deepEqual(calls[0], ['/usr/sbin/lsof', ['-w', '-a', '-d', 'cwd', '-u', String(process.getuid()), '-Fn']]);
  });
}));
await test('apply works with the macOS reader', () => fixture(async f => {
  const { tree } = f.hunt('one'), own = `p${process.pid}\nfcwd\nn/\n`;
  const apply = listing => withFolders(lsof(listing), async calls => [(await f.gc({ platform: 'darwin' }, '--apply')).rows.one, calls.length, fs.existsSync(tree)]);
  assert.deepEqual(await apply(own + `p77\nfcwd\nn${tree}\n`), ['KEEP process-active', 1, true]);
  assert.deepEqual(await apply(own), [removed, 2, false]);
}));
await test('a checkout path that lsof would print escaped keeps the hunt', () => fixture(async f => {
  f.hunt('one');
  await withFolders(lsof(`p${process.pid}\nfcwd\nn/\n`), async () => assert.equal((await f.gc({ platform: 'darwin' })).rows.one, 'KEEP process-visibility'));
}, {}, 'dépôt'));
await test('locks, declines and refusals anywhere in the repository keep every hunt', () => fixture(async f => {
  f.hunt('one'); const two = f.hunt('two');
  for (const [path, reason] of [[join(f.common, 'native-hunt.lock'), 'hunt-lock'], [join(two.state, 'native.lock'), 'hunt-lock'],
    [join(f.common, 'native-hunt-refusal.json'), 'refusal-retained']]) {
    put(path, 'held'); assert.equal((await f.gc()).rows.one, 'KEEP ' + reason, path); fs.rmSync(path);
  }
  assert.deepEqual((await f.gc()).rows, { one: ready, two: ready });
  f.hunt('declined', { declined: ['hunt: security'] });
  assert.deepEqual((await f.gc()).rows, { one: 'KEEP refusal-retained', two: 'KEEP refusal-retained', declined: 'KEEP incomplete-or-mismatched-publication' });
}));
await test('an unreadable clone is reported without holding back hunts, an unreadable worktree is not ignored', () => fixture(async f => {
  f.hunt('one'); fs.mkdirSync(join(f.clones, 'other/.git'), { recursive: true }); cp.execFileSync('mkfifo', [join(f.clones, 'other/pipe')]);
  const clone = await f.gc();
  assert.deepEqual([clone.status, clone.rows], [2, { one: ready }]); assert.match(clone.err, /^GC_INCOMPLETE clones .*size-unavailable\n$/);
  f.git('worktree', 'add', '-q', '--detach', join(f.root, 'linked')); cp.execFileSync('mkfifo', [join(f.root, 'linked/pipe')]);
  const worktree = await f.gc();
  assert.deepEqual([worktree.status, worktree.rows], [2, { one: 'KEEP inventory-incomplete' }]); assert.match(worktree.err, /GC_INCOMPLETE size /);
}));
const MiB = 1024 * 1024, large = Object.fromEntries(['a', 'b', 'c'].map(name => [name, Buffer.alloc(9 * MiB, name)]));
await test('contents are compared in a few Git processes, and a changed byte is found in any batch', () => fixture(async f => {
  const h = f.hunt('large'), { spawnSync } = cp; let batches = 0;
  cp.spawnSync = (command, args, options) => { if (args.includes('cat-file')) batches++; return spawnSync(command, args, options); };
  syncBuiltinESMExports();
  try { assert.equal(inspectHuntTree(f.repo, h.key).status, 'CANDIDATE'); }
  finally { cp.spawnSync = spawnSync; syncBuiltinESMExports(); }
  assert.equal(batches, 3); // 27 MiB in three large files, with 200 small files among them.
  for (const [name, position] of [['a', 0], ['c', 9 * MiB - 1], ['docs/file', 0], ['small/199', 0]]) {
    const path = join(h.tree, name), original = fs.readFileSync(path), changed = Buffer.from(original);
    changed[position] ^= 1;
    for (const bytes of [changed, original.subarray(1), Buffer.concat([original, Buffer.from('x')])]) {
      fs.writeFileSync(path, bytes);
      assert.deepEqual(inspectHuntTree(f.repo, h.key), { status: 'KEEP', reason: 'Checkout contents differ from HEAD' }, name);
    }
    fs.writeFileSync(path, original);
  }
}, { ...large, ...Object.fromEntries(Array.from({ length: 200 }, (_, i) => ['small/' + i, 'text ' + i])) }));
const second = createHash('sha1').update('blob 4\0two\n').digest('hex') + ' blob 4\n';
await test('two changed files cannot pass by lining up as their two committed ones', () => fixture(async f => {
  const h = f.hunt('shifted'); assert.equal(inspectHuntTree(f.repo, h.key).status, 'CANDIDATE');
  put(join(h.tree, 'a'), 'one'); put(join(h.tree, 'b'), 'tail\n' + second + 'two\n');
  assert.deepEqual(inspectHuntTree(f.repo, h.key), { status: 'KEEP', reason: 'Checkout contents differ from HEAD' });
}, { a: 'one\n' + second + 'tail', b: 'two\n' }));
await test('a commit made inside the checkout keeps it, moving between commits does not', () => fixture(async f => {
  const { tree } = f.hunt('one'), inside = (...args) => f.git('-C', tree, ...args);
  inside('checkout', '-q', '--detach', 'main'); inside('checkout', '-q', '--detach', f.head); assert.equal((await f.gc()).rows.one, ready);
  inside('checkout', '-q', '--detach', 'main'); f.git('checkout', '-q', '--detach', 'main'); put(join(f.repo, 'more'), 'more'); f.git('add', 'more'); f.git('commit', '-qm', 'more');
  inside('cherry-pick', f.git('rev-parse', 'HEAD')); inside('checkout', '-q', '--detach', f.head);
  assert.equal((await f.gc()).rows.one, 'KEEP commits-made-in-the-checkout');
}));
const snapshot = root => fs.readdirSync(root, { recursive: true }).sort().map(name => {
  const path = join(root, name); return [name, fs.lstatSync(path).isFile() ? fs.readFileSync(path, 'utf8') : null];
});
// Calls act(tree) during the second proof, the one apply makes while it holds the hunt lock.
const duringRecheck = act => { const seen = new Set(); return (repo, key) => {
  const result = inspectHuntTree(repo, key); if (seen.has(key)) act(result.path); seen.add(key); return result; }; };
async function gitCalls(replace, work, command = 'remove') {
  const { spawnSync } = cp, calls = [];
  cp.spawnSync = (program, args, options) => {
    if (!args.includes(command)) return spawnSync(program, args, options);
    calls.push([program, ...args]); const run = () => spawnSync(program, args, options);
    return replace ? replace(args.at(-1), run) : run();
  };
  syncBuiltinESMExports();
  try { await work(calls); } finally { cp.spawnSync = spawnSync; syncBuiltinESMExports(); }
}
await test('apply removes finished checkouts with plain git and keeps every record, and a second run finds none', () => fixture(async f => {
  const one = f.hunt('one'), two = f.hunt('two'), linked = join(f.root, 'linked');
  f.git('worktree', 'add', '-q', '--detach', linked); put(join(linked, 'open work'), 'mine');
  put(join(one.state, 'report.md'), 'report'); put(join(one.state, 'repro/F1.test.mjs'), 'repro');
  assert.deepEqual((await f.gc()).rows, { one: ready, two: ready }); assert.ok(fs.existsSync(one.tree) && fs.existsSync(two.tree));
  const outside = snapshot(f.root).filter(([name]) => !/\/tree(\/|$)/.test(name) && !name.startsWith('repo/.git/worktrees/tree'));
  await gitCalls(null, async calls => {
    assert.deepEqual(await f.gc({}, '--apply'), { status: 0, rows: { one: removed, two: removed }, err: '' });
    assert.deepEqual(calls.map(call => [call[0], ...call.slice(-4)]), [one, two].map(h => ['git', 'worktree', 'remove', '--', h.tree]));
    assert.ok(calls.every(call => !call.includes('--force') && !call.includes('-f')));
  });
  assert.deepEqual(snapshot(f.root), outside);
  assert.deepEqual(await f.gc({}, '--apply'), { status: 0, rows: {}, err: '' });
  f.git('worktree', 'add', '-q', '--detach', one.tree, f.head); assert.equal((await f.gc()).rows.one, ready);
}));
await test('apply keeps a hunt that changes, wakes up or is locked before the lock is held', () => fixture(async f => {
  const h = f.hunt('one'), lock = join(f.common, 'native-hunt.lock'); let child, clock = 0, proofs = 0;
  const cases = [
    ['KEEP checkout-contents-differ-from-head', { inspectHuntTree: (repo, key) => { if (proofs++) put(join(h.tree, 'ignored'), 'mine'); return inspectHuntTree(repo, key); } },
      () => fs.rmSync(join(h.tree, 'ignored'))],
    ['KEEP recent-hunt', { now: () => clock++ ? Date.now() : tomorrow() }],
    ['KEEP process-active', { inspectHuntTree: duringRecheck(tree => { child = cp.spawn('sleep', ['60'], { cwd: tree, stdio: 'ignore' }); }) },
      () => new Promise(done => { child.once('close', done); child.kill('SIGKILL'); })],
    ['KEEP process-visibility', { platform: 'win32' }],
  ];
  await gitCalls(null, async calls => {
    for (const [expected, options, undo] of cases) {
      assert.deepEqual(await f.gc(options, '--apply'), { status: 0, rows: { one: expected }, err: '' }); await undo?.(); assert.ok(!fs.existsSync(lock));
    }
    fs.symlinkSync('gone', join(h.state, 'native.lock')); assert.equal((await f.gc({}, '--apply')).rows.one, 'KEEP hunt-lock'); fs.unlinkSync(join(h.state, 'native.lock'));
    for (const path of [lock, join(h.state, 'native.lock')]) {
      fs.mkdirSync(path); assert.equal((await f.gc({}, '--apply')).rows.one, 'KEEP hunt-lock'); assert.ok(fs.existsSync(path)); fs.rmdirSync(path);
    }
    put(join(f.common, 'native-hunt-refusal.json'), 'held'); assert.equal((await f.gc({}, '--apply')).rows.one, 'KEEP refusal-retained');
    assert.deepEqual(calls, []);
  });
}));
await test('apply holds the hunt lock for the last checks', () => fixture(async f => {
  f.hunt('one'); const held = [];
  const inspect = (repo, key) => { held.push(fs.existsSync(join(f.common, 'native-hunt.lock'))); return inspectHuntTree(repo, key); };
  assert.equal((await f.gc({ inspectHuntTree: inspect }, '--apply')).rows.one, removed); assert.deepEqual(held, [false, true]);
}));
const failed = { one: 'KEEP removal-failed', two: 'KEEP stopped-after-failure' };
await test('apply stops at the first removal that Git refuses, and the checkouts stay whole', () => fixture(async f => {
  const trees = [f.hunt('one').tree, f.hunt('two').tree], files = trees.map(snapshot);
  const options = { inspectHuntTree: duringRecheck(tree => f.git('worktree', 'lock', tree)) };
  assert.deepEqual(await f.gc(options, '--apply'), { status: 2, rows: failed, err: '' });
  assert.deepEqual(trees.map(snapshot), files); assert.ok(!fs.existsSync(join(f.common, 'native-hunt.lock')));
}));
await test('apply reports a removal only when Git succeeded, both folders are gone and its lock was kept', async () => {
  const claimed = { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
  for (const [name, act, result] of [
    ['folder left', (f, h) => fs.mkdirSync(h.tree)], ['registration left', (f, h) => fs.mkdirSync(h.admin, { recursive: true })],
    ['git failed', () => {}, { ...claimed, status: 1 }], ['lock lost', f => fs.rmSync(join(f.common, 'native-hunt.lock'), { recursive: true })],
  ]) await fixture(async f => {
    const one = f.hunt('one'), two = f.hunt('two');
    await gitCalls(tree => { f.git('worktree', 'remove', '--', tree); act(f, one); return result ?? claimed; }, async calls => {
      assert.deepEqual(await f.gc({}, '--apply'), { status: 2, rows: failed, err: '' }, name); assert.equal(calls.length, 1, name);
    });
    assert.ok(fs.existsSync(two.tree), name);
  });
});
await test('apply never deletes a file that appears after the last proof', () => fixture(async f => {
  const { tree } = f.hunt('one'), late = name => put(join(tree, name), 'mine'), idle = { status: 'IDLE' };
  f.git('config', 'status.showUntrackedFiles', 'no');
  for (const name of ['ignored', 'untracked']) {
    let checks = 0; const inspectHuntQuiet = () => { if (checks++) late(name); return idle; };
    await gitCalls(null, async calls => {
      assert.deepEqual(await f.gc({ inspectHuntQuiet }, '--apply'), { status: 0, rows: { one: 'KEEP checkout-changed' }, err: '' }, name); assert.deepEqual(calls, []);
    });
    assert.equal(fs.readFileSync(join(tree, name), 'utf8'), 'mine'); fs.rmSync(join(tree, name));
  }
  await gitCalls(() => ({ status: 128, stdout: Buffer.alloc(0) }), async () => assert.equal((await f.gc({}, '--apply')).rows.one, 'KEEP checkout-changed'), 'status');
  // Later still, Git itself refuses an untracked file, whatever the repository's own setting says.
  await gitCalls((_, run) => { late('untracked'); return run(); }, async () => assert.equal((await f.gc({}, '--apply')).rows.one, failed.one));
  assert.equal(fs.readFileSync(join(tree, 'untracked'), 'utf8'), 'mine');
}));
await test('a warning from Git does not turn a removal into a failure', () => fixture(async f => {
  const { tree } = f.hunt('one'); let warning;
  await gitCalls((_, run) => { const result = run(); warning = String(result.stderr); return result; }, async () => {
    assert.deepEqual(await f.gc({}, '--apply'), { status: 0, rows: { one: removed }, err: '' });
  });
  assert.match(warning, /^warning: /); assert.ok(!fs.existsSync(tree));
}, { '.gitattributes': '!docs/file text\n' }));
await test('a removal is still named when its report line cannot be written, and none follows it', () => fixture(async f => {
  const one = f.hunt('one'), two = f.hunt('two'); let err = '';
  const status = await gcMain(['--repo', f.repo, '--clones-root', f.clones, '--apply'], { now: tomorrow,
    write(fd, bytes) { if (fd === 1 && String(bytes).startsWith('REMOVED')) throw new Error('closed'); if (fd === 2) err += bytes; return bytes.length; } });
  assert.equal(status, 2); assert.deepEqual([one, two].map(h => fs.existsSync(h.tree)), [false, true]);
  assert.equal(err, `GC_INCOMPLETE output ${JSON.stringify(one.tree)} removed-but-not-reported\nGC_INCOMPLETE output null output-unavailable\n`);
  err = ''; await gcMain(['--repo', f.repo, '--clones-root', f.clones, '--apply'], { write(fd, bytes) { if (fd === 1) throw new Error('closed'); err += bytes; return bytes.length; } });
  assert.equal(err, 'GC_INCOMPLETE output null output-unavailable\n');
}));
await test('the review status of a hunted commit is the same once its checkout is removed', () => fixture(async f => {
  const h = f.hunt('topic'), script = fileURLToPath(new URL('../graphs/hunt/skills/bughunt/review-status.mjs', import.meta.url));
  const status = () => JSON.parse(cp.execFileSync(process.execPath, [script, 'status', '--repo', f.repo, '--head', f.head, '--base', 'main'], { env, encoding: 'utf8' }));
  const before = status(); assert.deepEqual([before.hunted, before.disposition], [true, 'pass']);
  assert.equal((await f.gc({}, '--apply')).rows.topic, removed); assert.ok(!fs.existsSync(h.tree));
  assert.deepEqual(status(), before);
}));
await test('apply names the reason when a lock or refusal appears just before it takes the lock', () => fixture(async f => {
  const h = f.hunt('one'), refusal = join(f.common, 'native-hunt-refusal.json'), { mkdirSync } = fs;
  const inspectHuntQuiet = () => { put(refusal, 'held'); return { status: 'IDLE' }; };
  assert.equal((await f.gc({ inspectHuntQuiet }, '--apply')).rows.one, 'KEEP refusal-retained'); fs.rmSync(refusal);
  fs.mkdirSync = (path, ...rest) => { if (String(path).endsWith('native-hunt.lock')) mkdirSync(path); return mkdirSync(path, ...rest); };
  syncBuiltinESMExports();
  try { assert.equal((await f.gc({}, '--apply')).rows.one, 'KEEP hunt-lock'); }
  finally { fs.mkdirSync = mkdirSync; syncBuiltinESMExports(); }
  assert.ok(fs.existsSync(h.tree));
}));
await test('a stray file beside the hunt folders holds no lock, a link or an unreadable folder might', () => fixture(async f => {
  f.hunt('one'); const hunts = join(f.common, 'bughunt'), stray = join(hunts, 'pr-47.started');
  put(stray, ''); assert.deepEqual(await f.gc(), { status: 0, rows: { one: ready }, err: '' });
  assert.equal((await f.gc({}, '--apply')).rows.one, removed); fs.rmSync(stray);
  assert.deepEqual(huntLocks(f.common), []);
  for (const target of [f.root, 'gone']) { fs.symlinkSync(target, stray); assert.throws(() => huntLocks(f.common), target); fs.unlinkSync(stray); }
  if (process.getuid() !== 0) { fs.mkdirSync(stray, { mode: 0 }); assert.throws(() => huntLocks(f.common)); fs.rmdirSync(stray); }
}));
// Finishes a hunt with the real intake, then runs intake again as a lens fill does: same target, --base <merge-base>.
async function fillAfterHunt(f, target, path = env.PATH) {
  const intake = (...args) => {
    const script = fileURLToPath(new URL('../graphs/hunt/skills/bughunt/intake.mjs', import.meta.url));
    return JSON.parse(fs.readFileSync(cp.execFileSync(process.execPath, [script, f.repo, ...target, ...args], { env: { ...env, PATH: path }, encoding: 'utf8' }).split('\n')[0], 'utf8'));
  };
  const hunt = intake(), row = async () => (await f.gc()).rows[hunt.key];
  writeLedger(join(hunt.stateDir, 'ledger.json'), saveRun(emptyLedger(hunt.key), hunt, { status: 'done', findings: [], reason: 'no findings' }, hunt.at));
  assert.equal(await row(), ready);
  const fill = intake('--base', hunt.target.mergeBase);
  assert.deepEqual([fill.key, fill.target.head, fill.target.mergeBase], [hunt.key, f.head, hunt.target.mergeBase]); assert.equal(await row(), ready);
  // Another reviewed range or target is still a mismatch.
  for (const change of [{ mergeBase: f.head }, { mergeBase: undefined }, { kind: 'other' }]) {
    put(join(hunt.stateDir, 'intake.json'), JSON.stringify({ ...fill, target: { ...fill.target, ...change } }));
    assert.equal(await row(), 'KEEP incomplete-or-mismatched-publication', JSON.stringify(change));
  }
  return [hunt.target, fill.target];
}
await test('a lens fill keeps a finished hunt eligible after the base branch moved on', () => fixture(async f => {
  put(join(f.repo, 'later'), 'later'); f.git('add', '.'); f.git('commit', '-qm', 'later'); const moved = f.git('rev-parse', 'main');
  f.git('update-ref', 'refs/remotes/origin/main', moved);
  const [hunt, fill] = await fillAfterHunt(f, ['--branch', 'topic']);
  assert.equal(hunt.baseSha, moved); assert.equal(fill.baseSha, hunt.mergeBase); assert.notEqual(moved, hunt.mergeBase);
}));
await test('a lens fill keeps a finished hunt of a pull request eligible', () => fixture(async f => {
  const origin = join(f.root, 'origin.git'), bin = join(f.root, 'bin');
  f.git('init', '-q', '--bare', '-b', 'main', origin); f.git('remote', 'add', 'origin', origin); f.git('push', '-q', 'origin', 'main', 'topic');
  const pr = { number: 5, title: 't', body: '', baseRefName: 'main', headRefOid: f.head, url: 'u' };
  fs.mkdirSync(bin); fs.writeFileSync(join(bin, 'gh'), `#!/usr/bin/env node\nconsole.log(${JSON.stringify(JSON.stringify(pr))})\n`, { mode: 0o755 });
  const [hunt, fill] = await fillAfterHunt(f, ['--pr', '5'], bin + delimiter + env.PATH);
  assert.deepEqual([hunt.baseFetched, fill.baseFetched], [true, false]);
}));
