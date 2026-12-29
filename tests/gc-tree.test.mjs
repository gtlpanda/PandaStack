import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test as nodeTest } from 'node:test';
import { pathToFileURL } from 'node:url';
import { test as workflowTest } from '../scripts/workflow-harness.mjs';
import { emptyLedger, readLedger, renderReport, saveRun, writeLedger } from '../core/skills/findings/findings.mjs';
import { isCleanupPublication } from '../graphs/hunt/skills/bughunt/cleanup.mjs';
import { refusalMessage } from '../graphs/hunt/skills/bughunt/native-status.mjs';

const test = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url ? nodeTest : workflowTest;
const key = 'base..topic', at = '2026-01-01T00:00:00.000Z';
const temp = () => fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'gc-tree-'));
const put = (path, value) => fs.writeFileSync(path, value);
const done = (intake, ledger = emptyLedger(key)) => saveRun(ledger, intake, { status: 'done', findings: [] }, at);
await test('publication fails closed on a throwing getter', () => {
  const returnedLedger = { get runs() { throw new TypeError('unreadable'); } };
  assert.equal(isCleanupPublication({ finished: true, lastRun: { at, head: 'abc' }, ledger: {}, returnedLedger, reportMatches: true }), false);
});
await test('publication comparison permits only the two producer omissions', () => {
  const root = temp(), file = join(root, 'ledger.json');
  const intake = { key, target: { head: 'a'.repeat(40) } };
  try {
    for (const [name, top, latest, change, inMemory] of [
      ['top only', undefined, 'done'], ['latest only', 'done', undefined], ['both', undefined, undefined],
      ['equal in memory', undefined, undefined, undefined, true],
      ['runs getter', 'done', undefined, (a, runs) => Object.defineProperty(a.returnedLedger, 'runs', { get: () => runs })],
      ['explicit', 'done', 'done'], ['null drift', undefined, 'done', a => { a.returnedLedger.reason = null; }],
      ['empty drift', 'done', undefined, a => { a.returnedLedger.runs[1].reason = ''; }],
      ['older reason', 'done', 'done', a => { a.returnedLedger.runs[0].reason = 'changed'; }],
      ['older presence', 'done', 'done', a => { a.returnedLedger.runs[0].reason = undefined; }],
      ['findings', 'done', 'done', a => a.returnedLedger.findings.push({ finding_id: 'F1' })],
      ['timestamp drift', 'done', 'done', a => { a.returnedLedger.runs[1].at += '1'; }],
      ['unfinished', 'done', 'done', a => { a.finished = false; }],
      ...['at', 'head'].flatMap(field => [undefined, ''].map(value => [`${field} ${value}`, 'done', 'done', a => {
        for (const run of [a.lastRun, a.returnedLedger.runs[1]]) { if (value === undefined) delete run[field]; else run[field] = value; }
      }])),
      ...[false, 1, undefined].map(value => [`report ${value}`, 'done', 'done', a => { a.reportMatches = value; }]),
    ]) {
      const returnedLedger = done(intake, done(intake)), runs = returnedLedger.runs, latestRun = runs[1];
      delete runs[0].reason;
      returnedLedger.reason = top; latestRun.reason = latest;
      writeLedger(file, returnedLedger);
      const ledger = inMemory ? structuredClone(returnedLedger) : readLedger(file, key), bytes = fs.readFileSync(file);
      const publishedRuns = ledger.runs, publishedRun = publishedRuns[1];
      const args = { ledger, lastRun: publishedRun, finished: true, returnedLedger, reportMatches: true };
      change?.(args, runs);
      const before = structuredClone(args);
      assert.doesNotThrow(() => assert.equal(isCleanupPublication(args), !change, name), name);
      assert.deepEqual(args, before, name);
      assert.ok(Object.hasOwn(returnedLedger, 'reason') && Object.hasOwn(latestRun, 'reason'), name);
      assert.ok(args.ledger === ledger && args.returnedLedger === returnedLedger && returnedLedger.runs === runs && runs[1] === latestRun, name);
      assert.ok(ledger.runs === publishedRuns && publishedRuns[1] === publishedRun && args.lastRun === publishedRun, name);
      assert.deepEqual(fs.readFileSync(file), bytes, name);
    }
  } finally { fs.rmSync(root, { recursive: true }); }
});
function snapshot(root) {
  return fs.readdirSync(root, { recursive: true }).sort().map(name => {
    const path = join(root, name), stat = fs.lstatSync(path);
    return [name, stat.mode, stat.isDirectory() ? null : stat.isSymbolicLink() ? fs.readlinkSync(path) : fs.readFileSync(path)];
  });
}
function fixture(repo, submodule, rehunt) {
  const env = { PATH: process.env.PATH, TMPDIR: '/tmp', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const git = (...args) => cp.execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { env, encoding: 'utf8' }).trim();
  git('init', '-qb', 'main');
  put(join(repo, '.gitignore'), 'ignored\n'); put(join(repo, '.gitattributes'), 'file filter=guard\n'); put(join(repo, 'file'), Buffer.from([0xff, 0, 10]));
  put(join(repo, 'empty'), '');
  if (submodule) put(join(repo, '.gitmodules'), '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n');
  git('add', '.'); git('commit', '-qm', 'base');
  const other = git('rev-parse', 'HEAD'), common = join(repo, '.git'), stateDir = join(common, 'bughunt', key);
  if (submodule) git('update-index', '--add', '--cacheinfo', `160000,${other},sub`);
  git('commit', '--allow-empty', '-qm', 'hunt');
  const head = git('rev-parse', 'HEAD'), path = join(stateDir, 'tree');
  git('worktree', 'add', '-q', '--detach', path, rehunt ? other : head);
  if (rehunt) git('-C', path, 'checkout', '--quiet', '--detach', '--force', head);
  const gitfile = join(path, '.git'), adminDir = fs.readFileSync(gitfile, 'utf8').trim().slice(8);
  const intake = { version: 1, key, repo, tree: path, stateDir, target: { dirty: false, head } }, ledger = done(intake);
  const proof = name => join(stateDir, name), admin = name => join(adminDir, name);
  const publish = () => { put(proof('intake.json'), JSON.stringify(intake)); writeLedger(proof('ledger.json'), ledger); };
  publish(); put(proof('report.md'), renderReport(ledger));
  for (const name of ['fix', 'repro', 'evidence']) { fs.mkdirSync(proof(name)); put(join(proof(name), 'marker'), name); }
  git('config', 'filter.guard.clean', 'touch filter-ran; cat');
  return { git, head, other, path, adminDir, admin, proof, intake, ledger, publish, gitfile, common };
}
await test('inspection binds clean detached Git metadata and local history without writes', async () => {
  const { inspectHuntTree } = await import('../graphs/hunt/skills/bughunt/tree-proof.mjs');
  const link = path => { fs.renameSync(path, path + '.saved'); fs.symlinkSync(path + '.saved', path); };
  const cases = [
    ...(process.platform === 'linux' ? [
      ['unrelated stacked mounts', f => { f.stack = '/unrelated'; }, true],
      ['stack inside tree', f => { f.stack = f.path; }],
    ] : []),
    ['re-hunt', f => assert.equal(f.git('-C', f.path, 'rev-parse', 'HEAD'), f.head), true],
    ['ordinary'], ['optional metadata', f => { fs.mkdirSync(f.admin('refs'), { recursive: true }); put(f.admin('ORIG_HEAD'), f.head); }, true],
    ['submodule', f => assert.match(f.git('ls-tree', f.head, 'sub'), /^160000 commit /)],
    ['omitted reasons', f => { f.ledger.reason = f.ledger.runs[0].reason = undefined; f.publish(); }, true],
    ['unsafe key', f => { f.key = '../tree'; }], ['noncanonical repo', f => { f.repo += '/.'; }],
    ...['repo', 'tree', 'stateDir', 'key', 'version'].map(field => [`intake ${field}`, f => { f.intake[field] = 'wrong'; f.publish(); }]),
    ['dirty intake', f => { f.intake.target.dirty = true; f.publish(); }],
    ['ledger exceeds publication limit', f => fs.appendFileSync(f.proof('ledger.json'), ' '.repeat((8 << 20) + 1))],
    ...['intake.json', 'ledger.json', 'report.md'].flatMap(name => [
      [`missing ${name}`, f => fs.unlinkSync(f.proof(name)), name === 'report.md'], [`linked ${name}`, f => link(f.proof(name))],
      [`invalid ${name}`, f => put(f.proof(name), name === 'report.md' ? '' : '{')],
    ]),
    ...[['key', 'wrong'], ['target', {}], ['status', 'escalate'], ['reason', 'different']].map(([k, v]) => [`ledger ${k}`, f => { f.ledger[k] = v; f.publish(); }]),
    ...[['head', 'a'.repeat(40)], ['status', 'escalate'], ['at', ''], ['at', undefined], ['reason', undefined]].map(([k, v]) => [`run ${k} ${v}`, f => { f.ledger.runs[0][k] = v; f.publish(); }]),
    ['declined step', f => { f.ledger.runs[0].declined = ['hunt: security']; f.publish(); }],
    ...[[true, false], [false, true], [true, true]].map(([top, run]) => [`refusal ${top} ${run}`, f => {
      f.ledger.reason = top ? refusalMessage : 'done'; f.ledger.runs[0].reason = run ? refusalMessage : 'done'; f.publish();
    }]),
    ...['refs', 'ORIG_HEAD'].flatMap(name => (name === 'refs' ? ['file', 'link', 'populated'] : ['directory', 'link', 'malformed', 'different']).map(kind => [`${name} ${kind}`, f => {
      const path = f.admin(name);
      fs.rmSync(path, { recursive: true, force: true });
      if (kind === 'link') { fs.symlinkSync(name === 'refs' ? f.common + '/refs' : f.admin('HEAD'), path); }
      else if (kind === 'directory' || kind === 'populated') { fs.mkdirSync(path); if (kind === 'populated') put(join(path, 'extra'), f.head); }
      else put(path, kind === 'different' ? f.other : 'invalid');
    }, kind === 'different'])),
    ...['MERGE_HEAD', 'harness-dev', 'pandastack-runs', 'unexpected'].map(name => [name, f => put(f.admin(name), '')]),
    ['backlink', f => put(f.admin('gitdir'), f.path)], ['commondir', f => put(f.admin('commondir'), f.path)],
    ['gitfile', f => put(f.gitfile, `gitdir: ${f.common}\n`)], ['locked', f => f.git('worktree', 'lock', f.path)],
    ['attached', f => put(f.admin('HEAD'), 'ref: refs/heads/main\n')], ['wrong OID', f => put(f.admin('HEAD'), f.other + '\n')],
    ['mode', f => fs.chmodSync(join(f.path, 'file'), 0o755)], ['raw bytes', f => put(join(f.path, 'file'), Buffer.from([0xfe, 0, 10]))],
    ...['ignored', 'untracked', 'nested/.git'].map(name => [name, f => { if (name.includes('/')) fs.mkdirSync(join(f.path, 'nested')); put(join(f.path, name), ''); }]),
    ...['--assume-unchanged', '--skip-worktree', '--chmod=+x'].map(flag => [flag, f => f.git('-C', f.path, 'update-index', flag, 'file')]),
    ['intent to add', f => {
      f.git('-C', f.path, '-c', 'filter.guard.clean=', 'rm', '--cached', 'empty');
      f.git('-C', f.path, '-c', 'filter.guard.clean=', 'add', '-N', 'empty');
    }],
    ['sparse', f => f.git('config', 'core.sparseCheckout', 'true')],
    ['two default names', f => f.git('branch', 'master'), true], ['other branch name', f => f.git('branch', '-m', 'topic'), true],
    ['head held by a tag only', f => { f.git('tag', 'held'); f.git('update-ref', 'refs/heads/main', f.other); }],
    ['target base name', f => { f.intake.target = { ...f.intake.target, base: 'a'.repeat(40) }; put(f.proof('intake.json'), JSON.stringify(f.intake)); }, true],
    ['target merge base', f => { f.intake.target = { ...f.intake.target, mergeBase: f.other }; put(f.proof('intake.json'), JSON.stringify(f.intake)); }],
    ...[false, true].map(tracking => [`unreachable tracking=${tracking}`, f => {
      f.git('update-ref', 'refs/heads/main', f.other);
      if (tracking) { f.git('update-ref', 'refs/remotes/origin/main', f.head); f.git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'); }
    }, tracking]),
    ['shallow', f => put(join(f.common, 'shallow'), f.head + '\n')], ['partial', f => f.git('config', 'remote.origin.promisor', 'true')],
    ['unavailable Git', f => { f.spawn = () => ({ error: Object.assign(new Error('unavailable'), { code: 'ENOENT' }) }); }],
    ['denied report', f => { f.denied = f.proof('report.md'); }],
  ];
  for (const [name, prepare, optional] of cases) {
    const repo = temp();
    try {
      const f = { ...fixture(repo, name === 'submodule', name === 're-hunt'), repo, key };
      prepare?.(f);
      const before = snapshot(repo), { spawnSync } = cp, { readFileSync } = fs;
      if (f.spawn) cp.spawnSync = (cmd, ...args) => cmd === 'git' ? f.spawn() : spawnSync(cmd, ...args);
      fs.readFileSync = (path, ...args) => {
        if (f.stack && path === '/proc/self/mountinfo') return '1 0 0:1 / / rw - ext4 root rw\n' +
          [2, 3].map(id => `${id} 1 0:2 / ${f.stack.replaceAll(' ', '\\040')} rw - tmpfs tmpfs rw\n`).join('');
        if (path === f.denied) throw Object.assign(new Error('denied'), { code: 'EACCES' });
        return readFileSync(path, ...args);
      };
      syncBuiltinESMExports();
      let result;
      try { result = inspectHuntTree(f.repo, f.key); }
      finally { cp.spawnSync = spawnSync; fs.readFileSync = readFileSync; syncBuiltinESMExports(); }
      if (!prepare || optional) assert.deepEqual(result, { status: 'CANDIDATE', path: f.path, adminDir: f.adminDir, head: f.head, latestRun: { head: f.head, at } }, name);
      else { assert.equal(result.status, 'KEEP', name); assert.ok(typeof result.reason === 'string' && result.reason.length, name); assert.deepEqual(Object.keys(result).sort(), ['reason', 'status'], name); }
      assert.deepEqual(snapshot(repo), before, name);
    } finally { fs.rmSync(repo, { recursive: true }); }
  }
});
