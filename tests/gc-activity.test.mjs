import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { dirname, join, relative } from 'node:path';
import { test as nodeTest } from 'node:test';
import { pathToFileURL } from 'node:url';
import { test as workflowTest } from '../scripts/workflow-harness.mjs';
import { emptyLedger, renderReport, saveRun, writeLedger } from '../core/skills/findings/findings.mjs';
import { inspectHuntTree } from '../graphs/hunt/skills/bughunt/tree-proof.mjs';
import { inspectHuntActivity } from '../graphs/hunt/skills/bughunt/activity.mjs';
const test = pathToFileURL(process.argv[1] ?? '/').href === import.meta.url ? nodeTest : workflowTest;
const key = 'base..topic', second = '2026-01-01T00:00:00', time = (fraction = '') => second + fraction + 'Z';
const put = (path, data) => { fs.mkdirSync(dirname(path), { recursive: true }); fs.writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data)); };
const keep = reason => ({ status: 'KEEP', reason }), idle = { status: 'IDLE' };
const unavailable = 'run-store-unavailable', supervisor = 'supervisor-unavailable', visibility = 'process-visibility';
const boot = 'deadcafe-1111-2222-3333-444444444444', birth = boot + ':42', id = 'a'.repeat(32), sentinel = 'ACTIVITY_FIXTURE_SENTINEL';
function snapshot(root, fs) {
  const entries = [];
  function visit(dir) {
    // Recursive readdir follows directory symlinks, including the fake proc cwd.
    for (const name of fs.readdirSync(join(root, dir))) {
      const rel = join(dir, name), path = join(root, rel), stat = fs.lstatSync(path);
      entries.push([rel, stat.mode, stat.isDirectory() ? null : stat.isSymbolicLink() ? fs.readlinkSync(path) : fs.readFileSync(path)]);
      if (stat.isDirectory()) visit(rel);
    }
  }
  visit('');
  return entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
}
await test('activity fixture snapshot records cwd links without walking their targets', () => {
  const root = fs.mkdtempSync(join(fs.realpathSync(os.tmpdir()), 'gc-snapshot-'));
  try {
    const pid = join('proc', String(process.pid)), cwd = join(pid, 'cwd');
    put(join(root, 'marker'), 'fixture contents');
    fs.mkdirSync(join(root, pid), { recursive: true });
    fs.symlinkSync(root, join(root, cwd));
    const entries = snapshot(root, fs);
    assert.deepEqual(entries.map(([name]) => name), ['marker', 'proc', pid, cwd]);
    assert.equal(entries.at(-1)[2], root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
await test('activity retains uncertain or active evidence and clears a complete negative observation', () => {
  const noise = ['node', '-e', 'let x = 1;\nx++', 'x'.repeat(300), 'repo/file/child'];
  function host(f, uid, args = ['/sbin/init']) {
    const proc = join(f.root, 'proc');
    for (const [pid, flags, cmdline] of [['1', 0, args.join('\0') + '\0'], ['2', 0x200000, '']]) {
      put(join(proc, pid, 'stat'), pid + ' (task) S ' + '0 '.repeat(5) + flags + ' ' + '0 '.repeat(12) + '42\n');
      put(join(proc, pid, 'cmdline'), cmdline);
    }
    put(join(proc, '1/status'), 'Uid:\t' + Array(4).fill(uid).join('\t') + '\n');
    f.denied = '/proc/1/cwd';
  }
  const foreign = process.getuid() === 0 ? 1 : 0;
  const cases = [
    ...['locked', 'prunable'].map(flag => ['later ' + flag, 'binding-unavailable', f => { f.late = flag; }]),
    ['gc explicit default', idle, f => { f.argv = ['node', '/kit/scripts/pandastack.mjs', 'gc', '--repo', f.repo, '--clones-root', join(f.root, 'autobuild')]; }],
    ...[false, true].map(active => ['gc symlink entry ' + active, active ? 'process-active' : idle, f => {
      const script = join(f.root, 'pandastack.mjs'), bin = join(f.root, 'pandastack');
      put(script, ''); fs.symlinkSync(script, bin);
      f.argv = ['node', bin, 'gc', '--repo', f.repo, '--clones-root', active ? f.tree : join(f.root, 'autobuild')];
    }]),
    ['gc path still active', 'process-active', f => { f.argv = ['node', '/kit/scripts/pandastack.mjs', 'gc', '--repo', f.repo, '--clones-root', f.tree]; }],
    ...[false, true].map(active => ['prunable ' + active, active ? 'local-marker' : idle, f => {
      const sibling = join(f.root, 'gone');
      cp.execFileSync('git', ['-C', f.repo, 'worktree', 'add', '-q', '--detach', sibling, 'HEAD']);
      const admin = fs.readFileSync(join(sibling, '.git'), 'utf8').trim().slice(8);
      fs.renameSync(sibling, sibling + '-moved');
      if (active) put(join(admin, 'harness-build/app/driver.pid'), '123');
    }]),
    ['legacy python', 'supervisor-no-deserialize', f => {
      const image = Buffer.alloc(100); image[18] = image[19] = 1; fs.mkdirSync(f.registry, { recursive: true });
      fs.writeFileSync(join(f.registry, 'runs.db'), image); f.legacy = true;
    }],
    ...['deleted', 'missing parent', 'dangling link'].flatMap(kind => [false, true].map(active => [kind + ' ' + active, active ? 'process-active' : idle, f => {
      if (kind === 'deleted') f.cwd = join(f.root, 'gone (deleted)');
      if (kind === 'missing parent') f.argv.push('child/../missing.txt');
      if (kind === 'dangling link') { fs.symlinkSync('absent', join(f.root, 'dangling')); f.argv.push('dangling'); }
      if (active) f.argv.push(f.tree);
    }])),
    ['kernel thread and foreign init', idle, f => { host(f, foreign); f.argv = noise; }],
    ['same uid denied cwd', visibility, f => host(f, process.getuid())],
    ['shared checkout denied cwd', visibility, f => { host(f, foreign); f.shared = true; }],
    ['mixed credentials', visibility, f => {
      host(f, foreign);
      put(join(f.root, 'proc/1/status'), `Uid:\t${foreign}\t${process.getuid()}\t${foreign}\t${foreign}\n`);
    }],
    ['unknown uid denied cwd', visibility, f => host(f, '?')],
    ['foreign absolute path', 'process-active', f => host(f, foreign, ['task', f.tree])],
    ['foreign hunt', 'process-active', f => host(f, foreign, ['node', 'gate.mjs'])],
    ['empty user cmdline', visibility, f => { host(f, foreign); put(join(f.root, 'proc/1/cmdline'), ''); }],
    ['non-path words', idle, f => { f.argv = noise; }],
    ['path after noise', 'process-active', f => { f.argv = [...noise, f.tree]; }],
    ['command after noise', 'process-active', f => { f.argv = [...noise, 'gate.mjs']; }],
    ['busy cwd despite noise', 'process-active', f => { f.cwd = f.tree; f.argv = noise; }],
    ...[['.0001', '.0002', '.0003', idle], ['.0002', '.0001', '.0003', 'run-active'], ['.0001', '.0003', '.0002', 'run-active'], ['', '.0', '.000', idle]].map(([a,b,c,want]) => ['chronology ' + [a,b,c], want, f => f.run('run', a, [b,c])]),
    ['empty', idle], ['absent candidate', 'binding-unavailable', f => { f.candidate = undefined; }], ['extra field', 'binding-unavailable', f => { f.candidate.stateDir = f.root; }],
    ...['path', 'adminDir', 'latestRun', 'status'].map(field => [field, 'binding-unavailable', f => { f.candidate[field] = 'KEEP'; }]),
    ['repo alias', 'binding-unavailable', f => { f.repo += '/.'; }], ['metadata denied', 'binding-unavailable', f => { f.denied = join(f.common, 'worktrees'); }], ['publication', 'binding-unavailable', f => fs.unlinkSync(join(f.state, 'report.md'))],    ...['native-hunt.lock', 'bughunt/foreign/native.lock'].flatMap(name => ['empty', 'owner', 'link'].map(type => [name + type, 'hunt-lock', f => {
      const p = join(f.common, name); fs.mkdirSync(dirname(p), { recursive: true }); if (type === 'link') fs.symlinkSync('absent', p); else if (type === 'owner') put(join(p, 'owner.json'), { pid: process.pid, secret: sentinel }); else fs.mkdirSync(p);
    }])),
    ...[false, true].map(valid => ['receipt ' + valid, 'refusal-retained', f => {
      const directory = 'bughunt/' + key + '/native/retained', leaf = { id: '001-hunter', role: 'hunter', label: sentinel };
      put(join(f.common, 'native-hunt-refusal.json'), !valid ? sentinel : { version: 1, kind: 'provider_refusal', retryable: false, repository: f.common, run: { id: 'retained', directory },
        target: { kind: 'branch', label: sentinel, base: 'main', head: f.candidate.head }, leaf, protocol: { path: directory + '/001-hunter.jsonl', sha256: '0'.repeat(64), bytes: 1, event: 'error', line: 1 }, observedAt: time('.000'), statusPath: directory + '/status.json' });
    }]),
    ['declined step, no receipt', 'refusal-retained', f => { const target = { head: 'a'.repeat(40) }; put(join(f.common, 'bughunt/foreign/ledger.json'),
      saveRun(emptyLedger('foreign'), { target }, { status: 'done', findings: [], declined: ['hunt: security'] }, time())); }],
    ...['.git/harness-dev/scope-active', '.git/harness-build/app/driver.pid', '.git/harness-build/app/session.pid', '.harness/loop.pid'].map(name => [name, 'local-marker', f => put(join(f.repo, name), sentinel)]),
    ['bad config', 'local-unavailable', f => put(join(f.repo, 'autobuild.json'), sentinel)], ['configured loop', 'local-marker', f => { put(join(f.repo, 'autobuild.json'), { stateDir: 'custom' }); put(join(f.repo, 'custom/loop.pid'), sentinel); }],
    ['flock', 'flock-uncertain', f => { const lockFile = join(f.root, 'flock'); put(lockFile, ''); put(join(f.repo, 'autobuild.json'), { ciParity: { ciFile: 'ci.yml', steps: [{ name: 'ci', run: 'true' }], lockFile } }); }],
    ...['matching', 'ancestor', 'partial', 'reused', 'disjoint', 'denied'].map(kind => [kind, kind === 'disjoint' ? idle : 'host-registry', f => {
      const path = join(f.registry, 'host', id), root = kind === 'matching' ? f.repo : kind === 'ancestor' ? f.root : f.other; put(path, { id, root, branch: '', pid: process.pid, birth: kind === 'reused' ? boot + ':41' : birth, status: 'host', feature: null, ...(kind === 'partial' ? {} : { started: 1 }) });
      if (kind === 'denied') f.denied = path; }]),
    ...['running', 'queued', 'auth', 'usage_limit', 'reserved', 'disjoint', 'unowned', 'reader', '-wal', '-journal'].map(kind => [kind, kind === 'disjoint' ? idle : ['unowned', 'reader', '-wal', '-journal'].includes(kind) ? supervisor : 'supervisor-active', f => {
      const image = Buffer.alloc(100); image[18] = image[19] = 1; fs.mkdirSync(f.registry, { recursive: true }); fs.writeFileSync(join(f.registry, 'runs.db'), image);
      if (kind.startsWith('-')) put(join(f.registry, 'runs.db' + kind), 'sidecar'); if (kind === 'reader') return;
      const account = 'b'.repeat(64), waiting = ['auth', 'usage_limit'].includes(kind); f.sql = { runs: [{ id, root: kind === 'disjoint' ? f.other : f.repo, supervisor: process.pid, birth: kind === 'unowned' ? boot + ':41' : birth }], loops: [{ id, status: kind === 'queued' ? 'queued' : 'running' }],
        paths: [{ id, name: 'relative.txt', base: 'a'.repeat(40), frozen: 0 }], reservations: kind === 'reserved' ? [{ id, gib: 5 }] : [], members: [{ id, account }], budgets: waiting ? [{ account, kind }] : [] };
    }]),
    ...['', 'runs/', 'events/', 'events/run/'].flatMap(level => ['file', 'dir', 'link', 'other'].map(type => [level + type, unavailable, f => {
      const path = join(f.store, level, type === 'other' ? 'unexpected!' : '.tmp-abandoned'); fs.mkdirSync(dirname(path), { recursive: true });
      if (type === 'link') fs.symlinkSync('absent', path); else if (type === 'dir') fs.mkdirSync(path); else put(path, sentinel); }])),
    ...['shared', 'runs/.tmp-shared', 'override'].map(name => [name, unavailable, f => { const nested = join(f.store, name === 'override' ? 'runs/.tmp-shared' : name); f.run('run', undefined, [], nested); if (name === 'override') process.env.PANDASTACK_RUNS_DIR = nested; }]),
    ['denied store', unavailable, f => { f.run(); f.denied = join(f.store, 'events'); }], ['corrupt run', unavailable, f => put(join(f.store, 'runs/run.json'), sentinel)],    ...[false, true].map(secondStore => ['orphan ' + secondStore, 'run-store-orphan-events', f => { f.event(f.store, 'lost-run', 'started', 'started', time()); if (secondStore) { process.env.PANDASTACK_RUNS_DIR = join(f.root, 'external'); f.run('lost-run', undefined, undefined, process.env.PANDASTACK_RUNS_DIR); } }]),
    ['duplicate terminal', 'run-active', f => { f.run(); f.event(f.store, 'run', 'extra', 'failed', time()); }],    ['unclosed child', 'run-active', f => { f.run(); f.run('child', '', [], f.store, f.other, 'run'); }], ['unrelated complete', idle, f => f.run('other', '', undefined, f.store, f.other)],
    ...['intake.mjs', 'native-cli.mjs', 'review-status.mjs', 'gate.mjs', 'land.mjs', 'findings.mjs', 'evidence.mjs', 'hunt', 'bughunt', 'autobuild status', 'autobuild next', 'cli.mjs status', 'cli.mjs next', 'sh:autobuild status', 'sh:node cli.mjs next'].map(command => [command, 'process-active', f => { f.cwd = f.repo; f.argv = command.startsWith('sh:') ? ['sh', '-c', command.slice(3)] : ['node', ...command.split(' ')]; }]),
    ...['cwd', 'absolute', 'relative', 'alias', 'alias option', 'inline', 'separate', 'state child', 'sibling'].map(kind => [kind, kind === 'sibling' ? idle : 'process-active', f => {
      const alias = join(f.root, '-alias'); fs.symlinkSync(f.tree, alias); f.cwd = kind === 'cwd' ? f.tree : f.root;
      f.argv = ['node', ...({ absolute: [f.state], relative: [relative(f.root, f.tree)], alias: [alias], 'alias option': ['--tree=-alias'], inline: ['--tree=' + f.tree], separate: ['--admin', f.candidate.adminDir], 'state child': [f.tree + '-other'], sibling: [join(f.state + '-other', 'tree-other')] }[kind] ?? [])];
    }]),
    ...['denied', 'truncated', 'reuse', 'unsupported', 'inventory'].map(kind => [kind + ' process', visibility, f => { f.fault = kind; }]),
  ];
  const suite = fs.mkdtempSync(join(fs.realpathSync(os.tmpdir()), 'gc-activity-')), baseline = join(suite, 'baseline'); let proof;
  try { for (const [name, expected, prepare] of cases) {
    const root = join(suite, 'fixture'), repo = join(root, 'repo'), common = join(repo, '.git');
    const state = join(common, 'bughunt', key), tree = join(state, 'tree'), store = join(common, 'pandastack-runs'), registry = join(root, '.local/state/pandastack/autobuild'), proc = join(root, 'proc');
    const original = { ...fs, homedir: os.homedir, spawn: cp.spawnSync, platform: Object.getOwnPropertyDescriptor(process, 'platform'), out: process.stdout.write, err: process.stderr.write };
    const env = { ...process.env }, fdPaths = new Map(); let output = '', statReads = 0, observing = false;
    try {
      if (proof) fs.cpSync(baseline, root, { recursive: true });
      else { for (const path of [root, repo, proc, join(root, 'repo-other')]) fs.mkdirSync(path);
      const git = (...args) => cp.execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, TMPDIR: '/tmp', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).trim();
      git('init', '-qb', 'main'); put(join(repo, 'file'), 'tracked'); git('add', '.'); git('commit', '-qm', 'fixture');
      const head = git('rev-parse', 'HEAD'); git('worktree', 'add', '-q', '--detach', tree, head);
      const intake = { version: 1, key, repo, stateDir: state, tree, target: { dirty: false, head } }, ledger = saveRun(emptyLedger(key), intake, { status: 'done', findings: [], reason: sentinel }, time());
      put(join(state, 'intake.json'), intake); writeLedger(join(state, 'ledger.json'), ledger); put(join(state, 'report.md'), renderReport(ledger)); fs.cpSync(root, baseline, { recursive: true }); }
      delete process.env.PANDASTACK_RUNS_DIR; process.env.PANDASTACK_CLEAN_HUNT_TREE = '1';
      const event = (dir, runId, eventId, type, at) => put(join(dir, 'events', runId, eventId + '.json'), { schemaVersion: 1, id: eventId, runId, type, at, exitCode: { started: null, finished: 0, failed: 1 }[type] });
      const f = { root, repo, common, state, tree, store, registry, event, other: join(root, 'repo-other'), cwd: root, argv: ['node'],
        run(runId = 'run', start = '', events = ['', ''], dir = store, project = repo, parentRunId = null) {
          put(join(dir, 'runs', runId + '.json'), { schemaVersion: 1, id: runId, repo: project, runnerRoot: project, revision: null, runnerRevision: null, workflow: 'session', backend: 'codex', parentRunId, startedAt: time(start), settings: {} });
          event(dir, runId, 'z', 'started', time(events[0])); if (events.length) event(dir, runId, 'a', 'finished', time(events[1]));
        } };
      put(join(proc, 'self/mountinfo'), '1 0 0:1 / / rw - ext4 root rw\n2 1 0:2 / /proc rw - proc proc rw\n'); put(join(proc, 'sys/kernel/random/boot_id'), boot + '\n');
      const mapped = path => typeof path === 'string' && path.startsWith('/proc') ? path.replace(/^\/proc\/self\/fd\/(\d+)/, (_, fd) => fdPaths.get(+fd)).replace(/^\/proc(?=\/|$)/, proc) : path;
      const denied = () => { throw Object.assign(new Error(sentinel), { code: 'EACCES' }); };
      for (const fn of ['readFileSync', 'readlinkSync', 'lstatSync', 'readdirSync']) fs[fn] = (path, ...args) => {
        if (observing && f.shared && fn === 'lstatSync') {
          const stat = original.lstatSync(mapped(path), ...args);
          if (stat.isDirectory()) stat.mode |= 0o005;
          return stat;
        }
        if (observing && path === f.denied) denied(); return path === '/proc' && f.fault === 'inventory' ? [] : original[fn](mapped(path), ...args); };
      fs.statfsSync = () => ({ type: f.fault === 'unsupported' ? 0 : 0x9fa0 });
      fs.openSync = (path, ...args) => {
        if (observing && (path === f.denied || f.fault === 'denied' && path === '/proc/' + process.pid + '/cmdline')) denied();
        if (path === '/proc/' + process.pid + '/stat' && ++statReads > 1 && f.fault === 'reuse') path += '-reused';
        const file = mapped(path), fd = original.openSync(file, ...args); fdPaths.set(fd, file); return fd; };
      Object.defineProperty(process, 'platform', { ...original.platform, value: 'linux' }); os.homedir = () => root; syncBuiltinESMExports();
      proof ??= inspectHuntTree(repo, key); f.candidate = name === 'empty' ? inspectHuntTree(repo, key) : structuredClone(proof); assert.equal(f.candidate.status, 'CANDIDATE', f.candidate.reason); prepare?.(f);
      for (const [suffix, ticks] of [['', 42], ['-reused', 43]]) put(join(proc, String(process.pid), 'stat' + suffix), process.pid + ' (node) S ' + '0 '.repeat(18) + ticks + '\n');
      put(join(proc, String(process.pid), 'cmdline'), f.argv.join('\0') + (f.fault === 'truncated' ? '' : '\0')); fs.symlinkSync(f.cwd, join(proc, String(process.pid), 'cwd'));
      cp.spawnSync = (command, ...args) => command === 'python3' ? { status: f.sql ? 0 : 1, stdout: Buffer.from(JSON.stringify(f.sql ?? {})), stderr: Buffer.alloc(0) } : original.spawn(command, ...args);
      if (f.late) {
        let listings = 0;
        cp.spawnSync = (command, args, opts) => {
          const result = original.spawn(command, args, opts);
          if (args.includes('worktree') && args.includes('list') && ++listings === 2) {
            const target = 'worktree ' + tree + '\0HEAD ' + f.candidate.head + '\0detached';
            result.stdout = Buffer.from(result.stdout.toString().replace(target, target + '\0' + f.late));
          }
          return result;
        };
      }
      if (f.legacy) cp.spawnSync = (command, args, options) => original.spawn(command, command !== 'python3' ? args :
        ['-I', '-c', 'import sqlite3\nsqlite3.connect=lambda *a:object()\n' + args.at(-1)], options);
      syncBuiltinESMExports(); const before = snapshot(root, original); process.stdout.write = process.stderr.write = chunk => { output += chunk; return true; };
      try { observing = true; const result = inspectHuntActivity(f.repo, f.candidate); assert.deepEqual(result, typeof expected === 'string' ? keep(expected) : expected, name); if (name === 'empty') assert.deepEqual(inspectHuntActivity(f.repo, f.candidate), result); }
      finally { observing = false; process.stdout.write = original.out; process.stderr.write = original.err; }
      assert.equal(output, '', name); assert.deepEqual(snapshot(root, original), before, name); assert.equal(process.env.PANDASTACK_CLEAN_HUNT_TREE, '1');
    } finally {
      const { homedir, spawn, platform, out, err, ...files } = original; for (const fn of ['readFileSync', 'readlinkSync', 'lstatSync', 'readdirSync', 'statfsSync', 'openSync']) fs[fn] = files[fn]; os.homedir = homedir; cp.spawnSync = spawn; Object.defineProperty(process, 'platform', platform); syncBuiltinESMExports();
      for (const name of ['PANDASTACK_RUNS_DIR', 'PANDASTACK_CLEAN_HUNT_TREE']) if (env[name] === undefined) delete process.env[name]; else process.env[name] = env[name];
      fs.rmSync(root, { recursive: true, force: true }); }
  } } finally { fs.rmSync(suite, { recursive: true }); }
});
