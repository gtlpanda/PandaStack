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
      const receipt = primary(f.run('saved', saved).args), seen = [], denied = path && join(f.common, path);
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
        if (['fork', 'enterprise'].includes(name)) assert.equal(strict(), false);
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
