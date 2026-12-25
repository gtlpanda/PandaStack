import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nodeTest from 'node:test';
import { pathToFileURL } from 'node:url';
import { test as workflowTest } from '../../../scripts/workflow-harness.mjs';
import { withLstat } from '../../../tests/fs-fault-support.mjs';
import * as native from '../skills/bughunt/native-status.mjs';

const test = pathToFileURL(fs.realpathSync(process.argv[1] ?? '/')).href === import.meta.url ? nodeTest : workflowTest;
const { readFileSync: read, writeFileSync: write, unlinkSync: unlink, lstatSync: stat, mkdirSync: mkdir, rmSync: rm } = fs;
const { nativeArtifactHash: hash, publishNativeRefusal: primary, publishNativePartialStatus: primaryStatus,
  readRefusalInventoryAtCommon: inventory, publishAdditionalNativeRefusal: add,
  readAdditionalPartialStatusAtCommon: get, publishAdditionalNativePartialStatus: status } = native;
const invalid = { code: 'REFUSAL_STATE_INVALID' }, error = code => Object.assign(new Error(code), { code });
const [a, b, c, m, root] = [...'abcde'].map(letter => letter.repeat(40));
const branch = (head = a) => ({ kind: 'branch', label: 'branch fixture', base: 'main', head });
const pr = (head, number = 7) => ({ ...branch(head), kind: 'pr', label: `PR #${number}`, pr: number });
const json = value => JSON.stringify(value) + '\n';
function fixture(work) {
  const repo = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'refusal-scope-')), common = join(repo, 'common');
  const file = join(common, 'native-hunt-refusal.json'), extra = digest => join(common, `native-hunt-refusal-${digest}.json`);
  const snapshot = () => fs.readdirSync(common, { recursive: true }).sort().map(name => {
    const path = join(common, name), info = stat(path);
    return [name, info.mode, info.isSymbolicLink() ? fs.readlinkSync(path) : info.isFile() ? read(path) : null];
  });
  function run(id, target = branch()) {
    const directory = `bughunt/fixture/native/${id}`, runDir = join(common, directory);
    const leaf = { id: '001-hunter', role: 'hunter', label: 'fixture' }, protocolFile = join(runDir, `${leaf.id}.jsonl`);
    mkdir(runDir, { recursive: true }); write(protocolFile, json({ type: 'turn.failed', error: { message: 'synthetic refusal' } }));
    const protocol = native.nativeArtifactReference(common, protocolFile);
    return { directory, path: join(runDir, 'status.json'), leaves: [{ ...leaf, state: 'blocked', protocol, output: null }],
      args: { common, intake: { repo, target }, runDir, leaf, protocol: { ...protocol, event: 'turn.failed', line: 1 } } };
  }
  function rejects(action) { const before = snapshot(); assert.throws(action, invalid); assert.deepEqual(snapshot(), before); }
  function seed(bytes) { const digest = hash(bytes); write(extra(digest), bytes, { mode: 0o600 }); return digest; }
  try { mkdir(common); return work({ repo, common, file, extra, run, rejects, snapshot, seed }); }
  finally { rm(repo, { recursive: true, force: true }); }
}
function stub(owner, key, replacement, work) {
  const original = owner[key];
  owner[key] = (...args) => replacement(original, ...args); syncBuiltinESMExports();
  try { return work(); } finally { owner[key] = original; syncBuiltinESMExports(); }
}

await test('scope requires verified local history and canonical PR identity', async () => {
  const scope = new URL('../skills/bughunt/refusal-scope.mjs', import.meta.url);
  assert.ok(fs.existsSync(scope), 'the refusal scope module is available');
  const { refusalAppliesToTarget, refusalScopeDecision } = await import(scope);
  assert.equal(typeof refusalAppliesToTarget, 'function', 'refusal scope predicate');
  const parents = { [b]: [a], [m]: [c, a], [a]: [root], [c]: [root], [root]: [] };
  const reaches = (from, to) => from === to || parents[from].some(parent => reaches(parent, to));
  const redirects = ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG_COUNT', 'GIT_SHALLOW_FILE'];
  const url = 'https://github.com/Owner/Repo/pull/7';
  const cases = [
    ['same', branch(), true], ['non-PR null', { ...branch(), pr: null }, true], ['descendant', branch(b), true], ['sibling', branch(c), false],
    ['detached merge', { ...branch(m), kind: 'detached', label: `the detached HEAD at ${m.slice(0, 12)}`, pr: null }, true],
    ['rewrite', { ...pr(c), url: url.toLowerCase() }, true],
    ['fork', { ...pr(c), url: url.replace('Owner', 'Other') }, false],
    ['enterprise', { ...pr(c), url: url.replace('github.com', 'git.example.org') }, false],
    ['historical title', { ...pr(c), url }, true, { saved: { ...pr(a), label: 'PR #7: Update docs' } }],
    ['historical label branch', branch(c), false, { saved: { ...pr(a), label: 'PR #07' } }],
    ['legacy', { ...pr(c), url }, false], ['missing URL', pr(c), false],
    ['conflicting URL', { ...pr(c), url: url.replace('/7', '/8') }, false],
    ['too large', branch(), false], ['different PR', pr(c, 8), false], ['lookalike', { ...branch(c), label: 'PR #7' }, false],
    ...['PR #07', 'PR #7 / PR #8', 'PR #7\n'].map(label => [label, { ...pr(c), label }, false]),
    ['bad saved label', pr(c), false, { saved: { ...pr(a), label: 'PR #07' } }],
    ['wrong PR number', { ...pr(a), pr: 8 }, false], ['non-PR number', { ...branch(), pr: 7 }, false],
    ...[{ status: 2 }, { status: null, signal: 'SIGTERM' }, { error: error('EIO') }, { stdout: 'extra\n' }, { stderr: 'warning\n' }]
      .map((ancestry, i) => [`ancestry failure ${i}`, pr(c), false, { ancestry }]),
    ...['shallow', 'commit', 'walk', 'identity'].map(failure => [failure, pr(c), false, { failure }]),
    ...['info/grafts', 'objects/info/alternates', 'objects/info/http-alternates'].flatMap(path =>
      ['present', 'inaccessible'].map(mode => [`${path} ${mode}`, pr(c), false, { path, mode }])),
  ];
  const inherited = process.env;
  process.env = { ...inherited, ...Object.fromEntries(redirects.map(key => [key, '/unused-fixture-redirect'])) };
  try {
    for (const [name, target, expected, { ancestry, failure, path, mode, saved = pr(a) } = {}] of cases) fixture(f => {
      const receipt = primary(f.run('saved', pr(a)).args), seen = [], denied = path && join(f.common, path);
      receipt.target.label = saved.label;
      if (name !== 'legacy') receipt.target.url = url;
      const ancestor = `merge-base --is-ancestor ${a} ${target.head}`;
      let checked = false, badCall;
      const probes = new Set();
      const fault = kind => { probes.add(kind); return failure === kind; };
      const result = withLstat(file => {
        if (file !== denied) return;
        checked = true;
        if (mode === 'inaccessible') throw error('EACCES');
        return stat(f.file);
      }, () => stub(cp, 'spawnSync', (_original, bin, argv, { env, encoding, maxBuffer } = {}) => {
        const output = (stdout, fields = {}) => {
          const result = { status: 0, signal: null, stdout, stderr: '', ...fields };
          if (!encoding || encoding === 'buffer') for (const key of ['stdout', 'stderr']) result[key] = Buffer.from(result[key]);
          return result;
        };
        const args = argv.slice(argv.findIndex(arg => ['rev-parse', 'cat-file', 'rev-list', 'merge-base'].includes(arg)));
        const key = args.join(' '), heads = args.filter(arg => [a, target.head].includes(arg));
        if (bin !== 'git' || argv[0] !== '-C' || argv[1] !== f.repo || !env || redirects.some(key => Object.hasOwn(env, key))) badCall = argv;
        seen.push(key);
        switch (key) {
          case 'rev-parse --show-toplevel': return output(f.repo + '\n');
          case 'rev-parse --path-format=absolute --git-common-dir':
          case 'rev-parse --path-format=absolute --show-toplevel --git-common-dir':
            return output(`${args.includes('--show-toplevel') ? f.repo + '\n' : ''}${fault('identity') ? f.repo : f.common}\n`);
          case 'rev-parse --is-shallow-repository': return output(fault('shallow') ? 'true\n' : 'false\n');
          case ancestor: return output('', { status: reaches(target.head, a) ? 0 : 1, ...ancestry });
        }
        if (key === `cat-file -t ${heads[0]}`) return fault('commit') ? output('', { status: 128 }) : output('commit\n');
        if (args[0] === 'rev-list' && heads.length && args.includes('--objects') && args.includes('--missing=print')) {
          if (name === 'too large' && 1700000 * 41 > maxBuffer) return output('', { error: error('ENOBUFS') });
          return output(heads.join('\n') + '\n' + (fault('walk') ? `?${root}\n` : ''));
        }
        badCall = argv; return output('', { status: 128 });
      }, () => {
        const strict = () => refusalScopeDecision(f.repo, receipt, target);
        if (name === 'too large') assert.throws(strict, /object walk.*64 MiB/i);
        if (['legacy', 'missing URL', 'conflicting URL'].includes(name)) assert.throws(strict, invalid);
        if (['fork', 'enterprise'].includes(name)) assert.throws(strict, invalid);
        return refusalAppliesToTarget(f.repo, receipt, target);
      }));
      assert.equal(badCall, undefined, name);
      if (path) assert.ok(checked && seen.every(key => key.startsWith('rev-parse ')), name);
      if (failure) assert.ok(probes.has(failure), `${name} fixture reached its probe`);
      if (expected || ancestry || name === 'sibling') {
        for (const oid of [a, target.head]) assert.ok(seen.includes(`cat-file -t ${oid}`) && seen.some(key => key.startsWith('rev-list ') && key.split(' ').includes(oid)), name);
        if (a !== target.head) assert.equal(seen.at(-1), ancestor, name);
      }
      assert.equal(result, expected, name);
    });
  } finally { process.env = inherited; }
});

await test('admission distinguishes disjoint history from unknown history in a disposable repo', async () => {
  const { refusalScopeDecision } = await import('../skills/bughunt/refusal-scope.mjs');
  fixture(({ repo }) => {
    const git = (...args) => cp.execFileSync('git', ['-C', repo, '-c', 'user.name=Test',
      '-c', 'user.email=test@example.invalid', ...args], { encoding: 'utf8', env: {
      PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    } }).trim();
    git('init', '-q', '-b', 'main');
    const tree = git('write-tree');
    const commit = (...parents) => git('commit-tree', tree, '-m', String(parents.length), ...parents);
    const base = commit(), head = commit('-p', base);
    const receipt = { repository: join(repo, '.git'), target: branch(head) };
    assert.equal(refusalScopeDecision(repo, receipt, branch(base)), false);
    assert.equal(refusalScopeDecision(repo, receipt, branch(commit('-p', head))), true);
    assert.throws(() => refusalScopeDecision(repo, receipt, branch(a)), invalid);
  });
});

await test('standalone symlink reports a failing Git check with nonzero exit', () => {
  if (process.env.SCOPE_SYMLINK_CHILD) return;
  fixture(({ repo }) => {
    const link = join(repo, 'scope.mjs');
    fs.symlinkSync(new URL(import.meta.url), link);
    const run = cp.spawnSync(process.execPath, [link], {
      env: { PATH: repo, SCOPE_SYMLINK_CHILD: '1' }, encoding: 'utf8', timeout: 15000,
    });
    assert.match(run.stdout + run.stderr, /git ENOENT/);
    assert.equal(run.status, 1);
  });
});
function receiptForRun(receipt, id, directory, protocol) {
  return { ...receipt, run: { id, directory }, protocol, statusPath: `${directory}/status.json` };
}
function baseline(f) {
  const first = f.run('first'), receipt = primary(first.args), bytes = read(f.file);
  assert.deepEqual(Object.keys(receipt), ['version', 'kind', 'retryable', 'repository', 'run', 'target', 'leaf', 'protocol', 'observedAt', 'statusPath']);
  assert.deepEqual([Object.keys(receipt.run), Object.keys(receipt.target)], [['id', 'directory'], ['kind', 'label', 'base', 'head']]);
  assert.equal(bytes.toString(), json(receipt));
  const saved = primaryStatus(receipt, first.leaves);
  assert.equal(saved.refusalSha256, hash(bytes));
  return { first, receipt, bytes, saved };
}
function primarySelected(f, { first, receipt, bytes, saved }) {
  assert.deepEqual([native.readRefusalAtCommon(f.common), native.readPartialStatusAtCommon(f.common).status], [receipt, saved]);
  assert.deepEqual([read(f.file), read(first.path, 'utf8')], [bytes, json(saved)]);
}
await test('primary v1 path, key order, whole bytes and selection', () => fixture(f => primarySelected(f, baseline(f))));
await test('inventory validates saved bytes, digest order and historical receipts', () => fixture(f => {
  assert.equal(typeof inventory, 'function', 'receipt inventory API');
  assert.deepEqual(inventory(f.common), []);
  const { receipt, bytes } = baseline(f), list = () => inventory(f.common);
  const entries = ['second', 'third'].map(id => {
    const run = f.run(id), refusal = receiptForRun(receipt, id, run.directory, run.args.protocol);
    return { digest: f.seed(' ' + json(refusal)), refusal };
  }).sort((x, y) => x.digest.localeCompare(y.digest));
  rm(join(f.common, entries[0].refusal.run.directory), { recursive: true });
  const name = entry => entry.name ?? entry;
  stub(fs, 'readdirSync', (original, path, ...args) => path === f.common
    ? original(path, ...args).sort((x, y) => name(y).localeCompare(name(x))) : original(path, ...args),
  () => assert.deepEqual(list(), [{ digest: hash(bytes), refusal: receipt }, ...entries]));
  const fourth = f.run('fourth'), forged = receiptForRun(receipt, 'fourth', fourth.directory, fourth.args.protocol);
  for (const [digest, contents] of [[hash('{'), '{'], [hash('{}'), '{}'], ['0'.repeat(64), json(forged)]]) {
    const path = f.extra(digest);
    write(path, contents); assert.throws(list, invalid); unlink(path);
  }
  const path = f.extra(entries[0].digest);
  withLstat(file => { if (file === path) throw error('EACCES'); }, () => assert.throws(list, invalid));
  const linkTarget = join(f.common, 'linked-receipt.json');
  fs.renameSync(path, linkTarget); fs.symlinkSync(linkTarget, path); assert.throws(list, invalid);
  unlink(path); unlink(f.file); assert.throws(list, invalid);
}));
await test('additional publication validates PR identity and preserves exclusive receipts and primary selection', () => fixture(f => {
  assert.equal(typeof add, 'function', 'additional receipt publisher');
  const target = { ...pr(a), pr: 8 }, second = f.run('second', target), third = f.run('third');
  const candidate = () => add(second.args), withTarget = target => ({ ...second.args, intake: { ...second.args.intake, target } });
  f.rejects(() => add(third.args));
  write(f.file, '{}'); f.rejects(() => add(third.args)); unlink(f.file);
  const before = baseline(f);
  f.rejects(() => add(withTarget({ ...branch(), pr: 7 })));
  f.rejects(candidate);
  target.pr = 7; candidate();
  primarySelected(f, before);
  const { digest, refusal } = inventory(f.common)[1];
  assert.deepEqual([refusal.run.id, refusal.target.label, read(f.extra(digest), 'utf8'), stat(f.extra(digest)).mode & 0o777],
    ['second', target.label, json(refusal), 0o600]);
  for (const attempt of [candidate, () => add(withTarget(pr(b)))]) f.rejects(attempt);
  const saved = f.snapshot(); let collision;
  stub(fs, 'linkSync', (original, from, to) => {
    if (to === f.extra(hash(read(from)))) { collision = to; write(to, 'collision', { flag: 'wx' }); }
    return original(from, to);
  }, () => assert.throws(() => add(third.args)));
  assert.equal(read(collision, 'utf8'), 'collision'); unlink(collision);
  assert.deepEqual(f.snapshot(), saved);
  assert.deepEqual(primary(second.args), before.receipt);
  assert.deepEqual(primaryStatus(before.receipt, before.first.leaves), before.saved);
  primarySelected(f, before);
  assert.equal(fs.existsSync(second.path), false);
}));
await test('additional status binds to saved bytes and publication rejects hooks without side effects', () => fixture(f => {
  assert.equal(typeof get, 'function', 'additional status reader');
  assert.equal(typeof status, 'function', 'additional status publisher');
  const before = baseline(f), second = f.run('second'), third = f.run('third');
  add(second.args);
  const entry = inventory(f.common)[1]; unlink(f.extra(entry.digest));
  const digest = f.seed(' \n' + json(entry.refusal)), options = { common: f.common, digest, leaves: second.leaves };
  let hooks = 0;
  const accessor = (obj, key) => ({ ...obj, get [key]() { hooks++; return obj[key]; } });
  for (const [api, args] of [[add, third.args], [status, options]]) {
    const proxy = new Proxy(args, { get(obj, key) { hooks++; return obj[key]; },
      getPrototypeOf(obj) { hooks++; return Reflect.getPrototypeOf(obj); }, ownKeys(obj) { hooks++; return Reflect.ownKeys(obj); } });
    for (const bad of [accessor(args, 'common'), proxy]) f.rejects(() => api(bad));
  }
  f.rejects(() => status({ ...options, leaves: [accessor(second.leaves[0], 'protocol')] }));
  assert.equal(hooks, 0);
  assert.deepEqual(get(f.common, digest), { refusal: entry.refusal, status: null, report: { state: 'pending', text: null } });
  const current = status(options), view = get(f.common, digest);
  assert.deepEqual([current.refusalSha256, current.run.id, view.status], [digest, 'second', current]);
  assert.equal(view.report.state, 'last_recorded');
  assert.match(view.report.text, /Last recorded/);
  assert.deepEqual(fs.readdirSync(second.args.runDir).sort(), ['001-hunter.jsonl', 'status.json']);
  const input = JSON.parse(read(second.path));
  assert.equal('report' in input, false);
  primarySelected(f, before);
  for (const bad of [null, '{', json({ ...input, refusalSha256: before.saved.refusalSha256 })]) {
    if (bad === null) unlink(second.path); else write(second.path, bad);
    assert.deepEqual(get(f.common, digest), { refusal: entry.refusal, status: null, report: { state: 'pending', text: null } });
    status(options); assert.deepEqual(get(f.common, digest), view);
  }
  f.rejects(() => status({ ...options, digest: entry.digest }));
}));
await test('receipt and status reject physical run aliases and keep inode precision', () => fixture(f => {
  assert.equal(typeof add, 'function', 'additional receipt publisher');
  const first = f.run('Run'), receipt = primary(first.args);
  const runDir = join(first.args.runDir, '..', 'run'), directory = 'bughunt/fixture/native/run';
  const protocol = { ...first.args.protocol, path: `${directory}/${receipt.leaf.id}.jsonl` };
  let offset = 0n;
  withLstat((path, real) => {
    if (path !== first.args.runDir && path !== runDir) return;
    const stats = real(first.args.runDir), ino = 9007199254740992n + (path === runDir ? offset : 0n);
    return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { ino: typeof stats.ino === 'bigint' ? ino : Number(ino) });
  }, () => {
    f.rejects(() => add({ ...first.args, runDir, protocol }));
    const digest = f.seed(json(receiptForRun(receipt, 'run', directory, protocol)));
    f.rejects(() => inventory(f.common));
    f.rejects(() => status({ common: f.common, digest, leaves: [{ ...first.leaves[0], protocol: { ...first.leaves[0].protocol, path: protocol.path } }] }));
    offset = 1n;
    assert.deepEqual(inventory(f.common).map(entry => entry.refusal.run.id), ['Run', 'run']);
  });
}));
await test('new primary and additional PR receipts retain validated repository identity', () => fixture(f => {
  const url = 'https://github.com/example/project/pull/7';
  const first = f.run('first', { ...pr(a), url }), second = f.run('second', { ...pr(b), url });
  f.rejects(() => primary({ ...first.args, intake: { target: { ...pr(a), pr: 8, url } } }));
  const saved = primary(first.args);
  assert.deepEqual(Object.keys(JSON.parse(read(f.file)).target), ['kind', 'label', 'base', 'head']);
  assert.deepEqual(native.readRefusalAtCommon(f.common), saved);
  primaryStatus(saved, first.leaves);
  assert.equal(native.readPartialStatusAtCommon(f.common).report.state, 'current');
  add(second.args);
  assert.deepEqual(inventory(f.common).map(e => e.refusal.target.url), [url, url]);
  const companion = join(f.common, 'native-pr-v1-' + hash(read(f.file)) + '.json');
  write(companion, '{'); assert.equal(inventory(f.common)[0].refusal.target.url, undefined);
  unlink(companion); assert.equal(inventory(f.common)[0].refusal.target.url, undefined);
}));
await test('unrecognized PR URLs omit only the URL on both publication paths', () => {
  for (const url of ['https://github.com/mona_octo/repo/pull/7', 'http://enterprise/acme/app/pull/7',
    'https://github.com/example/project/pull/9', 'https://github.com/acme/' + 'a'.repeat(4096) + '/pull/7']) fixture(f => {
    const target = { ...pr(a), url };
    primary(f.run('first', target).args);
    add(f.run('second', target).args);
    for (const { refusal } of inventory(f.common))
      assert.deepEqual(refusal.target, { ...branch(), kind: 'pr', label: 'PR #7' });
  });
});
await test('malformed receipt sections always raise the coded refusal error', () => fixture(f => {
  const receipt = primary(f.run('first').args);
  for (const field of ['target', 'run', 'leaf', 'protocol']) {
    for (const bad of [null, false, 7, 'x', [], {}]) {
      write(f.file, json({ ...receipt, [field]: bad }));
      assert.throws(() => native.readRefusalAtCommon(f.common), invalid);
    }
  }
}));
await test('large intake and failed refresh preserve the receipt and last recorded snapshot', () => fixture(f => {
  baseline(f); const second = f.run('large');
  second.args.intake.files = Array(50001).fill('ordinary.js');
  const { digest } = add(second.args), options = { common: f.common, digest, leaves: second.leaves };
  status(options); assert.equal(get(f.common, digest).report.state, 'last_recorded');
  assert.throws(() => status({ ...options, leaves: Array(1001).fill(second.leaves[0]) }), invalid);
  assert.equal(get(f.common, digest).report.state, 'last_recorded');
}));
await test('only proven dead owners are reclaimed and cleanup faults preserve commits', () => fixture(f => {
  baseline(f); const second = f.run('reserved'), lock = join(f.common, 'native-receipt.lock');
  mkdir(lock);
  const token = join(lock, 'baed7061-4fba-4c64-9a2e-b7193cbc0fe6');
  const start = cp.execFileSync('ps', ['-p', String(process.pid), '-o', 'lstart='], { encoding: 'utf8', env: { PATH: '/bin:/usr/bin', LC_ALL: 'C', TZ: 'UTC' } }).trim();
  write(token, json({ pid: process.pid, start }), { mode: 0o600 });
  f.rejects(() => add(second.args));
  stub(process, 'kill', () => { throw error('EPERM'); }, () => f.rejects(() => add(second.args)));
  stub(process, 'kill', () => { throw error('ESRCH'); }, () => add(second.args));
  f.rejects(() => add(second.args));
  const third = f.run('other');
  const result = stub(fs, 'rmdirSync', () => { throw error('EIO'); }, () => add(third.args));
  assert.ok(inventory(f.common).some(row => row.digest === result.digest));
  add(f.run('fourth').args);
}));
await test('legacy primary labels round trip and malformed neighbors do not hide healthy evidence', () => fixture(f => {
  const { receipt } = baseline(f);
  for (const label of ['PR #07', 'PR #7: Update docs', 'unrecognized']) {
    const saved = { ...receipt, target: { ...receipt.target, kind: 'pr', label } };
    write(f.file, json(saved)); assert.deepEqual(inventory(f.common)[0].refusal, saved);
  }
  const second = f.run('other'), { digest } = add(second.args);
  const corrupt = f.seed('{');
  const rows = native.inspectRefusalInventoryAtCommon(f.common);
  assert.equal(rows.find(row => row.digest === corrupt).code, invalid.code);
  assert.equal(rows.find(row => row.digest === digest).refusal.run.id, 'other');
  assert.throws(() => inventory(f.common), invalid);
  status({ common: f.common, digest, leaves: second.leaves });
  assert.equal(get(f.common, digest).report.state, 'last_recorded');
  const oversized = f.seed('x'.repeat(65537));
  assert.equal(native.inspectRefusalInventoryAtCommon(f.common).find(row => row.digest === oversized).code, invalid.code);
  assert.equal(get(f.common, digest).report.state, 'last_recorded');
  write(f.file, '{'); assert.equal(get(f.common, digest).report.state, 'last_recorded');
  assert.throws(() => get(f.common, corrupt), invalid);
}));
await test('a rejected replacement leaves only the last recorded input', () => fixture(f => {
  baseline(f); const other = f.run('refresh'), { digest } = add(other.args);
  const args = { common: f.common, digest, leaves: other.leaves };
  status(args); const view = get(f.common, digest);
  assert.throws(() => status({ ...args, result: { coverage: [{ lens: 'logic', status: 'partial', areas: 1.5 }] } }), invalid);
  const update = { ...args, result: { coverage: [{ lens: 'logic', status: 'partial', areas: 2 }] } };
  stub(fs, 'renameSync', () => { throw error('EIO'); }, () => assert.throws(() => status(update), { code: 'EIO' }));
  assert.deepEqual(get(f.common, digest), view);
  status(update); assert.match(get(f.common, digest).report.text, /areas: 2/);
}));
await test('inventory inspection partitions good and bad rows even at capacity', () => fixture(f => {
  const { receipt } = baseline(f);
  for (const count of [0, 1, 3, 255]) {
    for (let n = inventory(f.common).length - 1; n < count; n++) {
      const dir = 'bughunt/fixture/native/x' + n;
      f.seed(json(receiptForRun(receipt, 'x' + n, dir, { ...receipt.protocol, path: dir + '/001-hunter.jsonl' })));
    }
    for (const bad of [1, 3]) {
      const names = Array.from({ length: bad }, (_, n) => join(f.common, 'native-hunt-refusal-bad' + n + '.json'));
      for (const name of names) write(name, '{');
      const rows = native.inspectRefusalInventoryAtCommon(f.common);
      assert.equal(rows.filter(row => row.refusal).length, count + 1);
      assert.equal(rows.filter(row => row.code).length, bad);
      names.forEach(name => unlink(name));
    }
  }
  const other = f.run('last'), lock = join(f.common, 'native-receipt.lock');
  mkdir(lock); write(join(lock, 'unknown'), '{'); f.rejects(() => add(other.args)); rm(lock, { recursive: true });
  const { digest } = add(other.args);
  const overflow = f.run('overflow'); f.rejects(() => add(overflow.args));
  write(join(f.common, 'native-hunt-refusal-backup.json'), '{}');
  assert.equal(get(f.common, digest).refusal.run.id, 'last');
}));
await test('renamed repositories need matching stable identity', async () => {
  const { refusalScopeDecision } = await import('../skills/bughunt/refusal-scope.mjs');
  fixture(f => {
    const git = (...args) => cp.execFileSync('git', ['-C', f.repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args],
      { encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim();
    git('init', '-q'); const tree = git('write-tree'), head = name => git('commit-tree', tree, '-m', name);
    const named = (name, repositoryId) => ({ ...pr(head(name)), repositoryId, url: 'https://github.com/acme/' + name + '/pull/7' });
    primary(f.run('stable', named('before', 'R_7')).args);
    const saved = inventory(f.common)[0].refusal;
    const record = { ...saved, repository: join(f.repo, '.git') };
    assert.equal(inventory(f.common)[0].refusal.target.repositoryId, 'R_7');
    assert.equal(refusalScopeDecision(f.repo, record, named('after', 'R_7')), true);
    assert.equal(refusalScopeDecision(f.repo, record, named('other', 'R_8')), false);
    assert.throws(() => refusalScopeDecision(f.repo, record, named('unknown', undefined)), invalid);
  });
});
await test('descriptor size includes the final hashes and newline on both paths', () => {
  for (const additional of [false, true]) fixture(f => {
    if (additional) baseline(f);
    const run = f.run('x'.repeat(250)), entry = additional ? add(run.args) : primary(run.args);
    const publish = leaves => additional ? status({ common: f.common, digest: entry.digest, leaves }) : primaryStatus(entry, leaves);
    const rows = Array.from({ length: 999 }, (_, n) => {
      const prefix = String(n + 2).padStart(4, '0'), id = prefix + '-hunter';
      const ref = file => ({ path: run.directory + '/' + file, bytes: 10, sha256: '0'.repeat(64) });
      return { id, role: 'hunter', label: 'a', state: 'completed', protocol: ref(id + '.jsonl'), output: ref(prefix + '.result.json') };
    });
    const leaves = [...run.leaves, ...rows], start = publish(leaves);
    const pending = { ...start, report: { path: run.directory + '/partial-report.md', state: 'pending', bytes: null, sha256: null, semanticSha256: null } };
    let gap = 1048500 - Buffer.byteLength(json(pending));
    for (const row of rows) { const n = Math.min(255, gap); row.label += 'a'.repeat(n); gap -= n; }
    assert.equal(gap, 0);
    if (additional) {
      publish(leaves); assert.equal(get(f.common, entry.digest).report.state, 'last_recorded');
      return;
    }
    assert.equal(publish(leaves).report.state, 'pending');
    const final = rows.at(-1); final.label += 'a'.repeat(77);
    const compact = JSON.stringify(pending);
    assert.equal(Buffer.byteLength(compact), 1048576);
    write(run.path, compact);
    assert.deepEqual(native.readPartialStatusAtCommon(f.common).status, pending);
    assert.throws(() => publish(leaves), invalid);
  });
});
