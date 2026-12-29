// pandastack gc on real finished hunts, in throwaway repositories.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { test as nodeTest } from 'node:test';
import { pathToFileURL } from 'node:url';
import { test as workflowTest } from '../scripts/workflow-harness.mjs';
import { emptyLedger, saveRun, writeLedger } from '../core/skills/findings/findings.mjs';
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
      const intake = { version: 1, key, repo, stateDir: state, tree, target: { dirty: false, head, base: 'origin/main' } };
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
  const original = { spawn: cp.spawnSync, readdir: fs.readdirSync, readlink: fs.readlinkSync }, calls = [];
  cp.spawnSync = (command, ...rest) => { if (!command.endsWith('lsof')) return original.spawn(command, ...rest); calls.push([command, rest[0]]); return listing; };
  fs.readdirSync = (path, ...rest) => path === '/proc' ? Object.keys(listing) : original.readdir(path, ...rest);
  fs.readlinkSync = (path, ...rest) => {
    const pid = /^\/proc\/(\d+)\/cwd$/.exec(path)?.[1]; if (!pid) return original.readlink(path, ...rest);
    if (!listing[pid]) throw Object.assign(new Error('denied'), { code: 'EACCES' }); return listing[pid];
  };
  syncBuiltinESMExports();
  try { return await work(calls); }
  finally { cp.spawnSync = original.spawn; fs.readdirSync = original.readdir; fs.readlinkSync = original.readlink; syncBuiltinESMExports(); }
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
