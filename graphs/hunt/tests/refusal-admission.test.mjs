import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import nodeTest from 'node:test';
import { test as workflowTest } from '../../../scripts/workflow-harness.mjs';
import { emptyLedger, writeLedger } from '../../../core/skills/findings/findings.mjs';
import * as review from '../skills/bughunt/review-status.mjs';
import * as native from '../skills/bughunt/native-status.mjs';
import { intake } from '../skills/bughunt/intake.mjs';
import { adoptNativeHuntRefusal, withNativeRepoLock, runNativeHunt } from '../skills/bughunt/native-runner.mjs';
import { gateDecision } from '../skills/bughunt/gate.mjs';
import { fillLedgerPath } from '../skills/bughunt/lens-providers.mjs';
const { readFileSync: read, writeFileSync: write, mkdirSync: mkdir, realpathSync: real } = fs;
const test = import.meta.main ? nodeTest : workflowTest;
const slug = 'acme/widget', url = `https://github.com/${slug}/pull/7`, missing = 'f'.repeat(40);
const invalid = { code: 'REFUSAL_STATE_INVALID' }, held = /prior retained receipt prevents native hunt dispatch/;
const target = head => ({ kind: 'branch', label: 'fixture', base: 'main', head });
const paths = s => [s?.refusalFile, s?.statusFile, s?.reportFile];
const blocked = (s, kind = 'provider_refusal') => assert.deepEqual([s.blocked, s.kind, s.hunted, s.retryable], [true, kind, false, false]);
function noRedirects() { for (const key of ['GIT_DIR', 'GIT_COMMON_DIR']) assert.equal(Object.hasOwn(process.env, key), false); }
async function fixture(work, format = 'sha1') {
  const env = process.env, restores = []; let repo;
  process.env = { PATH: env.PATH, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' };
  try {
    noRedirects(); repo = fs.mkdtempSync(join(real(tmpdir()), 'refusal-admission-'));
    const git = (...args) => cp.execFileSync('git', ['-C', repo, '-c', 'core.hooksPath=/dev/null',
      '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main', '--object-format=' + format); const common = join(real(repo), '.git');
    assert.deepEqual([native.nativeCommonDirectory(repo), real(common)], [common, common]);
    function commit(file, ...parents) {
      if (parents.length) git('read-tree', parents.at(-1)); write(join(repo, file), file); git('add', file);
      return git('commit-tree', git('write-tree'), '-m', file, ...parents.flatMap(p => ['-p', p]));
    }
    const base = commit('base.js'), a = commit('a.js', base), desc = commit('desc.js', a), b = commit('b.js', base);
    const merge = commit('b.js', b, desc), docs = commit('README.md', base); git('remote', 'add', 'origin', 'https://github.com/' + slug);
    for (const [ref, head] of [['heads/main', a], ['remotes/origin/main', base], ['heads/topic', b], ['remotes/origin/topic', a]]) git('update-ref', `refs/${ref}`, head);
    const file = join(common, 'native-hunt-refusal.json'), lock = join(common, 'native-hunt.lock'), extra = digest => join(common, `native-hunt-refusal-${digest}.json`);
    function seed(id = 'primary', selected = target(a)) {
      const runDir = join(common, 'bughunt/fixture/native', id), leaf = { id: '001-hunter', role: 'hunter', label: 'fixture' };
      const protocolFile = join(runDir, leaf.id + '.jsonl'); mkdir(runDir, { recursive: true }); write(protocolFile, '{"type":"turn.failed"}\n');
      return { runDir, common, intake: { target: selected }, leaf, protocol: { ...native.nativeArtifactReference(common, protocolFile), event: 'turn.failed', line: 1 } };
    }
    const status = (head, options) => review.reviewStatus(repo, head, { base, ...options });
    return await work({ git, repo, common, file, lock, a, b, merge, docs, seed, extra, status, pass(head) {
      const key = head.slice(0, 12), ledger = { ...emptyLedger(key), target: { head, mergeBase: base }, status: 'done', runs: [{ head, status: 'done' }] };
      writeLedger(join(common, 'bughunt', key, 'ledger.json'), ledger); assert.equal(status(head).disposition, 'pass');
    }, stub(owner, key, replace) {
      const original = owner[key]; restores.push(() => { owner[key] = original; });
      owner[key] = (...args) => replace(original, ...args); syncBuiltinESMExports(); } });
  } finally {
    try { restores.reverse().forEach(restore => restore()); syncBuiltinESMExports(); if (repo) fs.rmSync(repo, { recursive: true, force: true }); }
    finally { process.env = env; }
  }
}
const fixtureCases = (cases, work) => async () => { for (const item of cases) await fixture(f => work(f, item)); };
const leaves = ({ leaf, protocol: { path, sha256, bytes } }) => [{ ...leaf, state: 'blocked', output: null, protocol: { path, sha256, bytes } }];
const artifactPaths = (receipt, { runDir }) => receipt.endsWith('/native-hunt-refusal.json')
  ? [receipt, join(runDir, 'status.json'), join(runDir, 'partial-report.md')] : [receipt, null, null];
const noAdvice = decision => assert.doesNotMatch(decision, /(?:re[- ]?)?run .*hunt|disable .*gate|PANDASTACK_REVIEW_GATE=0/i);
await test('fixture isolates inherited Git redirects across async rejection', async () => {
  const outer = process.env, unused = join(tmpdir(), `unused-admission-${process.pid}`);
  const redirects = [join(unused, 'git'), join(unused, 'common')], injected = { ...outer, GIT_DIR: redirects[0], GIT_COMMON_DIR: redirects[1] };
  const sentinel = new Error('fixture sentinel'); let repo;
  try { assert.ok(redirects.every(path => !fs.existsSync(path))); process.env = injected;
    await assert.rejects(fixture(async f => { repo = f.repo; await Promise.resolve(); noRedirects(); throw sentinel; }), e => e === sentinel);
    assert.equal(process.env, injected); assert.deepEqual([process.env.GIT_DIR, process.env.GIT_COMMON_DIR, fs.existsSync(repo)], [...redirects, false]);
  } finally { process.env = outer; }
});
await test('review scopes cached coverage and binds additional metadata to its receipt', () => fixture(f => {
  [f.a, f.b, f.merge].forEach(f.pass); const first = f.seed(), second = f.seed('additional', target(f.b));
  const saved = native.publishNativePartialStatus(native.publishNativeRefusal(first), leaves(first));
  for (const head of [f.a, f.merge]) { const s = f.status(head); blocked(s); assert.equal(s.refusalFile, f.file); }
  assert.deepEqual([f.status(f.b).hunted, f.status(f.b).disposition], [true, 'pass']);
  const { digest } = native.publishAdditionalNativeRefusal(second), expectedPaths = artifactPaths(f.extra(digest), second);
  write(join(second.runDir, 'status.json'), JSON.stringify(saved));
  const s = f.status(f.b); blocked(s);
  assert.deepEqual([s.refusalSha256, s.provisional, paths(s)], [digest, null, expectedPaths]);
  assert.doesNotMatch(s.reason, /partial report|status\.json/i);
  assert.equal(f.status(f.a).reportState, 'current');
}));
await test('merge lookup uses validated repository and pinned PR identity', () => fixture(f => {
  f.pass(f.b); native.publishNativeRefusal(f.seed()); native.publishAdditionalNativeRefusal(f.seed('numbered', { ...target(f.a), kind: 'pr', label: 'PR #7', pr: 7, url }));
  const [gh, log, response] = ['gh', 'lookup', 'response'].map(name => join(f.repo, name)), ambient = 'other/widget';
  write(gh, `#!${process.execPath}
const fs = require('node:fs'), args = process.argv.slice(2), env = process.env.GH_REPO, index = args.indexOf('--repo');
const checkout = () => new URL(require('node:child_process').execFileSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim()).pathname.slice(1);
const repo = index < 0 ? env ?? checkout() : args[index + 1], response = JSON.parse(fs.readFileSync('response'));
fs.writeFileSync('lookup', JSON.stringify({ args, env, repo })); if (!response) process.exit(1);
console.log(JSON.stringify(repo === '${slug}' ? response : { ...response, url: 'https://github.com/' + repo + '/pull/7' }));`, { mode: 0o700 });
  process.env.GH_REPO = ambient; const pr = { number: 7, headRefOid: f.a, baseRefName: 'main', url }, merge = `gh pr merge 7 --match-head-commit ${f.b}`;
  const refusal = /Provider refusal/, lookup = /could not read the PR/, wrong = /other than this checkout/;
  for (const [command, session, child, explicit = null, reply = pr, expected = refusal] of [
    ...[' -R ', ' --repo='].map(flag => [merge + flag + slug, ambient, ambient, slug]),
    ...[`GH_REPO=${slug} `, `export GH_REPO=${slug}; `].map(prefix => [prefix + merge, ambient, slug]),
    [merge, slug, slug], ['GH_REPO= ' + merge, ambient, undefined],
    [merge, slug, slug, null, { ...pr, url: undefined }, /returned PR/i],
    [merge, slug, slug, null, { ...pr, url: url.replace(slug, ambient) }, /returned PR/i],
    ...[undefined, 0, '7'].map(number => [merge, slug, slug, null, { ...pr, number }, lookup]),
    [merge, slug, slug, null, null, lookup], [merge, ambient, undefined, null, pr, wrong],
  ]) {
    write(response, JSON.stringify(reply)); fs.rmSync(log, { force: true }); const decision = gateDecision(command, f.repo, { env: { GH_REPO: session, PANDASTACK_GATE_GH: gh } });
    if (expected) assert.match(decision, expected, command); else assert.equal(decision, null, command);
    if (expected === wrong) { assert.equal(fs.existsSync(log), false); continue; }
    const { args, env, repo } = JSON.parse(read(log)), repoFlag = args.indexOf('--repo');
    assert.deepEqual([repoFlag < 0 ? null : args[repoFlag + 1], env, repo, args[args.indexOf('--json') + 1].split(',').includes('url')], [explicit, child, slug, true], command);
    if (expected === refusal) noAdvice(decision); }
}));
await test('corruption and later unknown scope block both consumers', fixtureCases(['primary', 'digest', 'missing commit', 'capacity'], async (f, fault) => {
  native.publishNativeRefusal(f.seed()); if (fault === 'primary') write(f.file, '{');
  const extra = ['digest', 'missing commit'].includes(fault) ? native.publishAdditionalNativeRefusal(f.seed('additional', target(fault === 'digest' ? f.b : missing))) : null;
  if (fault === 'digest') fs.renameSync(f.extra(extra.digest), f.extra('0'.repeat(64)));
  if (fault === 'missing commit') assert.deepEqual(native.readRefusalInventoryAtCommon(f.common).map(e => e.refusal.target.head), [f.a, missing]);
  let reached = false; if (fault === 'capacity') f.stub(cp, 'spawnSync', (spawn, bin, args, options) => {
    if (bin !== 'git' || args[1] !== f.repo || !args.includes('rev-list') || !args.includes('--objects')) return spawn(bin, args, options);
    reached = true; return { error: Object.assign(new Error('fixture capacity'), { code: 'ENOBUFS' }) };
  });
  const s = f.status(f.a); blocked(s, 'invalid_refusal_state');
  if (fault === 'primary' || fault === 'digest') assert.match(s.reason, /^Unreadable or invalid native hunt receipt\./);
  if (fault === 'capacity') { assert.ok(reached); assert.ok(s.reason.includes('Git object walk exceeded 64 MiB. Scope remains unknown and review is blocked.')); }
  await assert.rejects(withNativeRepoLock(f.repo, () => assert.fail('unexpected callback')), invalid);
}));
await test('scoped preflight and both repository lock boundaries use the requested target', () => fixture(async f => {
  const resolve = () => target(f.b), preflight = review.scopedRefusalPreflight, list = () => native.readRefusalInventoryAtCommon(f.common);
  const unexpected = () => assert.fail('unexpected target resolution or callback'), first = f.seed(), second = f.seed('additional', target(f.b));
  const publish = () => native.publishAdditionalNativeRefusal(second).digest; let attempts = 0, digest;
  const deny = (promise, expected, hold = false) => assert.rejects(promise,
    e => e.code === 'NATIVE_HUNT_REFUSED' && e.outcome.refusalFile === expected() && held.test(e.message) === hold);
  native.publishNativeRefusal(first); const lockForB = () => withNativeRepoLock(f.repo, unexpected, resolve);
  f.stub(fs, 'mkdirSync', (create, path, ...args) => { if (path === f.lock) attempts++; return create(path, ...args); });
  await deny(withNativeRepoLock(f.repo, unexpected), () => f.file); assert.equal(attempts, 0);
  assert.equal(await withNativeRepoLock(f.repo, () => 'allowed', resolve), 'allowed');
  assert.equal(attempts, 1); attempts = 0;
  assert.deepEqual([preflight(null, [], unexpected), preflight(f.repo, list(), resolve)], [null, null]);
  assert.throws(() => preflight(f.repo, list(), () => target(missing)), invalid);
  digest = publish(); const selected = () => f.extra(digest); assert.deepEqual(preflight(f.repo, list(), resolve), { ...list()[1], index: 1 });
  f.git('update-ref', 'refs/heads/main', f.b);
  await deny(withNativeRepoLock(f.repo, unexpected), selected);
  await deny(lockForB(), selected); assert.equal(attempts, 0);
  fs.unlinkSync(selected()); fs.unlinkSync(f.file); digest = undefined; await withNativeRepoLock(f.repo, () => {}, unexpected);
  f.stub(fs, 'writeFileSync', (save, path, ...args) => {
    save(path, ...args); if (path === join(f.lock, 'owner.json')) { native.publishNativeRefusal(first); digest = publish(); }
  });
  f.git('update-ref', 'refs/heads/main', f.b);
  await deny(withNativeRepoLock(f.repo, unexpected), selected);
  await deny(lockForB(), selected); assert.ok(digest); assert.equal(attempts, 2);
}));
await test('direct admission rejects intake scope before preparation or dispatch', fixtureCases(['tokenless', 'live', 'no file', 'invalid JSON', 'missing', 'malformed'], async (f, mode) => {
  const first = f.seed(), second = f.seed('additional', target(f.b)), stateDir = join(f.repo, 'intake'), logs = [];
  let attempts = 0, calls = 0; mkdir(stateDir);
  const selected = mode === 'malformed' ? { head: f.b } : mode === 'missing' ? undefined : target(f.b);
  if (mode !== 'no file') write(join(stateDir, 'intake.json'), mode === 'invalid JSON' ? '{' : JSON.stringify({ target: selected })); const run = async lockToken => { native.publishNativeRefusal(first);
    const extra = ['tokenless', 'live'].includes(mode) ? native.publishAdditionalNativeRefusal(second) : null;
    f.stub(fs, 'mkdirSync', (create, path, ...args) => {
      if (path === f.lock || path === stateDir || path.startsWith(stateDir + '/')) { attempts++; assert.fail('unexpected native preparation'); }
      return create(path, ...args); });
    const result = await runNativeHunt({ repo: f.repo, stateDir, lockToken, log: m => logs.push(m),
      processRunner: () => { calls++; assert.fail('unexpected process dispatch'); } });
    assert.deepEqual([result.code, result.ledger, attempts, calls], [12, null, 0, 0]);
    if (extra) {
      assert.deepEqual([result.outcome?.kind, result.outcome?.retryable, paths(result.outcome)],
        ['provider_refusal', false, artifactPaths(f.extra(extra.digest), second)]);
      assert.equal(result.outcome.refusalSha256, extra.digest);
      assert.ok(logs.join('\n').includes(f.extra(extra.digest)));
      assert.doesNotMatch(logs.join('\n'), /report=|status=|partial report|inspect saved status/i);
    } else assert.match(logs.join('\n'), /refusal state is invalid|Cannot determine refusal scope/i); };
  if (mode === 'live') await withNativeRepoLock(f.repo, run); else await run();
}));
await test('review exemptions precede refusals and create reports the blocked origin tip', () => fixture(f => {
  native.publishNativeRefusal(f.seed()); write(join(f.repo, 'autobuild.json'), '{"deliveryMode":"pr-first"}'); const decide = flags => gateDecision('gh pr create --head topic ' + flags, f.repo);
  native.publishAdditionalNativeRefusal(f.seed('docs', target(f.docs))); blocked(f.status(f.docs, { base: null }));
  assert.deepEqual([f.status(f.docs).docsOnly, decide('--draft'), f.status(f.b).hunted], [true, null, false]);
  const reason = decide(''); assert.ok(reason.includes(f.status(f.a).reason)); noAdvice(reason);
  const unknown = f.status(missing), base = f.status(f.a, { base: missing });
  assert.deepEqual([unknown.hunted, unknown.docsOnly, base.hunted, base.baseMissing], [false, false, false, true]);
}));

await test('reject noncanonical PR inputs before coverage and normalize safe digits', () => fixture(f => {
  f.pass(f.b);
  for (const pr of ['0x7', ' 7', '7 ', '07', '7.0', '1e1', '9007199254740992', 7n, '', 0, -1, 1.5, true])
    blocked(f.status(f.b, { pr }), 'invalid_refusal_state');
  const key = 'pr-7', head = f.b;
  writeLedger(join(f.common, 'bughunt', key, 'ledger.json'), {
    ...emptyLedger(key), target: { head, pr: 7 }, status: 'done', runs: [{ head, status: 'done' }],
  });
  for (const pr of [7, '7']) assert.equal(f.status(head, { pr, base: null }).key, key);
  native.publishNativeRefusal(f.seed('pr', { ...target(f.a), kind: 'pr', label: 'PR #7', pr: 7, url }));
  for (const pr of [7, '7']) blocked(f.status(f.b, { pr, prUrl: url }), 'invalid_refusal_state');
  assert.equal(f.status(f.b, { pr: 8 }).disposition, 'pass');
}));
await test('preflight never exposes resolver exceptions or rerun advice', () => fixture(f => {
  for (const text of ['Re-run the hunt', 'Disable the review gate']) assert.throws(() => noAdvice(text));
  for (const code of [undefined, 'REFUSAL_STATE_INVALID']) {
    const fail = () => { throw Object.assign(new Error('private'), { code }); };
    assert.throws(() => review.scopedRefusalPreflight(f.repo, [{}], fail),
      e => e.code === invalid.code && !('cause' in e) && !e.message.includes('private'));
  }
}));

await test('repository selectors must match the origin host before lookup and the returned PR afterward', () => fixture(f => {
  f.pass(f.b);
  const gh = join(f.repo, 'stub-gh'), log = join(f.repo, 'queried'), reply = join(f.repo, 'reply');
  write(gh, '#!' + process.execPath + '\nconst fs=require("node:fs");fs.writeFileSync("queried",process.env.GH_HOST||"");console.log(fs.readFileSync("reply","utf8"));', { mode: 0o700 });
  const respond = url => write(reply, JSON.stringify({ number: 7, headRefOid: f.b, baseRefName: 'main', url }));
  const decide = (cmd, env = {}) => gateDecision(cmd, f.repo, { env: { PANDASTACK_GATE_GH: gh, ...env } });
  respond(url);
  const merge = 'gh pr merge 7', other = 'elsewhere.example/' + slug;
  for (const [cmd, env] of [
    [merge + ' -R ' + other], [merge + ' --repo=' + other], [merge, { GH_REPO: other }],
    [merge, { GH_HOST: 'elsewhere.example' }], ['export GH_HOST=elsewhere.example; ' + merge],
    ['GH_HOST=elsewhere.example gh pr create --head topic'], ['gh pr merge https://' + other + '/pull/7'],
    [merge + ' -R ' + slug + ' --repo ' + other], [merge + ' -R ' + other + ' -R ' + slug],
    [merge + ' -R github.com:8443/' + slug], [merge + ' -R' + other],
  ]) {
    assert.ok(decide(cmd, env), cmd);
    assert.equal(fs.existsSync(log), false, cmd);
  }
  for (const origin of ['git@github.com:acme/widget.git', 'ssh://git@github.com:22/acme/widget.git', 'https://github.com:443/acme/widget']) {
    f.git('remote', 'set-url', 'origin', origin);
    assert.equal(decide(merge + ' --repo github.com/' + slug), null);
  }
  respond('https://' + other + '/pull/7');
  assert.match(decide(merge + ' -R ' + slug), /returned PR/i);
  f.git('remote', 'set-url', 'origin', 'https://' + other);
  assert.equal(decide('GH_HOST=elsewhere.example ' + merge + ' -R ' + slug), null);
  assert.equal(read(log, 'utf8'), 'elsewhere.example');
}));
await test('a blocked tip outranks a ledger error in either order', fixtureCases(['local', 'origin', 'neither'], (f, which) => {
  if (which !== 'neither') native.publishNativeRefusal(f.seed('known', target(which === 'local' ? f.b : f.a)));
  else mkdir(join(f.common, 'bughunt'));
  f.stub(fs, 'readdirSync', (list, path, ...args) => {
    if (path === join(f.common, 'bughunt')) throw new Error('ledger unavailable');
    return list(path, ...args);
  });
  const decision = gateDecision('gh pr create --head topic', f.repo);
  assert.match(decision, which === 'neither' ? /cannot read/i : /Provider refusal.*Do not retry/);
  noAdvice(decision);
}));

await test('bare merges use checkout defaults while explicit destinations must be provable', () => fixture(f => {
  f.pass(f.b);
  const gh = join(f.repo, 'fake-view'), marker = ['private', 'fixture', 'value'].join('-');
  const userInfo = ['x-access-token', marker].join(':');
  const response = { number: 7, headRefOid: f.b, baseRefName: 'main', url };
  write(gh, '#!' + process.execPath + '\nconsole.log(' + JSON.stringify(JSON.stringify(response)) + ')', { mode: 0o700 });
  const decide = suffix => gateDecision('gh pr merge 7' + suffix, f.repo, { env: { PANDASTACK_GATE_GH: gh } });
  for (const [origin, known] of [
    ['https://github.com/acme/widget.git', true], ['git@github.com:acme/widget.git', true],
    ['ssh://git@github.com:22/acme/widget.git', true], ['ssh://git@ssh.github.com:443/acme/widget.git', true],
    ['git@ssh.github.com:acme/widget.git', true], ['https://user@github.com/acme/widget', true],
    ['https://' + userInfo + '@github.com/acme/widget', true],
    ['git@github-work:acme/widget.git', false], ['ssh://git@work/acme/widget', false],
  ]) {
    f.git('remote', 'set-url', 'origin', origin);
    for (const [suffix, pass] of [['', true], [' -R acme/widget', known], [' -R other.example/acme/widget', false]]) {
      const reason = decide(suffix);
      if (pass) assert.equal(reason, null);
      else {
        assert.match(reason, /checkout/i);
        assert.doesNotMatch(reason, /refusal|do not retry/i);
        assert.ok(!reason.includes(marker));
      }
    }
  }
  for (const suffix of [' -R https://' + userInfo + '@other.example/acme/widget',
    ' -R acme/widget --repo https://' + userInfo + '@other.example/acme/widget'])
    assert.ok(!decide(suffix).includes(marker));
}));

await test('historical intake keeps the matching refusal and rejects a contradictory number', () => fixture(async f => {
  const pr = { ...target(f.a), kind: 'pr', label: 'PR #7: Update docs', pr: 7 };
  const first = f.seed('historical', pr);
  native.publishNativeRefusal(first);
  for (const number of [7, 8]) {
    write(join(f.repo, 'intake.json'), JSON.stringify({ target: { ...pr, pr: number } }));
    const result = await runNativeHunt({ repo: f.repo, stateDir: f.repo, processRunner: assert.fail });
    assert.equal(result.code, 12);
    if (number === 7) assert.deepEqual(paths(result.outcome), artifactPaths(f.file, first));
    else assert.equal(result.outcome?.kind === 'provider_refusal', false);
  }
}));
await test('retained admission reads bounded regular intake only', () => fixture(async f => {
  native.publishNativeRefusal(f.seed());
  const file = join(f.repo, 'intake.json'), logs = [];
  write(file, JSON.stringify({ target: target(f.a) }));
  let blocking = false, probed = false;
  f.stub(fs, 'readFileSync', (read, path, ...args) => {
    if (path === file) { blocking = true; throw new Error('unexpected blocking read'); }
    return read(path, ...args);
  });
  f.stub(fs, 'openSync', (open, path, flags, ...args) => {
    if (path === file) {
      probed = Boolean(flags & fs.constants.O_NONBLOCK);
      throw Object.assign(new Error('unreadable'), { code: 'EIO' });
    }
    return open(path, flags, ...args);
  });
  const result = await runNativeHunt({ repo: f.repo, stateDir: f.repo, log: m => logs.push(m), processRunner: assert.fail });
  assert.deepEqual([result.code, blocking, probed], [12, false, true]);
  assert.match(logs.join('\n'), /retained refusal/i);
}));
await test('default preflight cannot fetch HEAD while checking retained receipts', () => fixture(async f => {
  native.publishNativeRefusal(f.seed());
  delete process.env.GIT_NO_LAZY_FETCH;
  let seen;
  f.stub(cp, 'spawnSync', (spawn, bin, argv, options) => {
    if (bin === 'git' && argv.includes('HEAD^{commit}')) {
      seen = options.env?.GIT_NO_LAZY_FETCH;
      return { status: 1, stdout: '', stderr: '' };
    }
    return spawn(bin, argv, options);
  });
  await assert.rejects(withNativeRepoLock(f.repo, assert.fail), invalid);
  assert.equal(seen, '1');
}));

await test('unsupported optional PR URL preserves exact and descendant denials', fixtureCases([true, false], async (f, locked) => {
  const pr = { ...target(f.a), kind: 'pr', label: 'PR #7: docs', pr: 7, url: 'https://github.com/mona_octo/widget/pull/7' };
  const first = f.seed('optional', pr);
  const run = async lockToken => {
    native.publishNativeRefusal(first);
    for (const head of [f.a, f.merge, f.b]) {
      write(join(f.repo, 'intake.json'), JSON.stringify({ target: { ...pr, head } }));
      const result = await runNativeHunt({ repo: f.repo, stateDir: f.repo, lockToken, processRunner: assert.fail });
      assert.equal(result.code, 12);
      if (head === f.b) assert.equal(result.outcome, undefined);
      else assert.deepEqual([result.outcome?.kind, result.outcome?.retryable, paths(result.outcome)],
        ['provider_refusal', false, artifactPaths(f.file, first)]);
    }
  };
  if (locked) await withNativeRepoLock(f.repo, run); else await run();
}));

await test('all matching decisions are required before a fresh review, never a cached pass', () => fixture(async f => {
  const { resolveIncident } = await import('./owner-terminal.mjs');
  for (const head of [f.a, f.merge, f.b]) f.pass(head);
  native.publishNativeRefusal(f.seed());
  const first = native.readRefusalInventoryAtCommon(f.common)[0].digest;
  resolveIncident(f.repo, first, 'Reviewed first incident');
  for (const head of [f.a, f.merge]) {
    const s = f.status(head);
    blocked(s, 'resolved_with_limitation');
    assert.equal(s.reviewRequired, true);
    assert.deepEqual(s.resolvedReceipts, [first]);
  }
  assert.equal(f.status(f.b).disposition, 'pass');
  const second = native.publishAdditionalNativeRefusal(f.seed('second', target(f.merge))).digest;
  blocked(f.status(f.merge));
  assert.equal(f.status(f.merge).refusalFile, f.extra(second));
  resolveIncident(f.repo, second, 'Reviewed second incident');
  assert.deepEqual(f.status(f.merge).resolvedReceipts, [first, second]);
  assert.deepEqual(f.status(f.a).resolvedReceipts, [first]);
  write(join(f.common, 'native-resolutions', second + '.json'), '{}');
  blocked(f.status(f.merge), 'invalid_refusal_state');
}));

await test('review CLI accepts only checkout-bound PR URLs for a rewritten head', () => fixture(f => {
  f.pass(f.b);
  native.publishNativeRefusal(f.seed());
  const extra = native.publishAdditionalNativeRefusal(f.seed('pr', { ...target(f.a), kind: 'pr', label: 'PR #7', pr: 7, url }));
  function cli(...args) {
    return cp.spawnSync(process.execPath, [join(import.meta.dirname, '../skills/bughunt/review-status.mjs'),
      'status', '--repo', f.repo, '--head', f.b, ...args], { encoding: 'utf8' });
  }
  const ok = cli('--pr', '7', '--pr-url', url);
  assert.equal(ok.status, 0, ok.stderr);
  const s = JSON.parse(ok.stdout);
  blocked(s);
  assert.equal(s.refusalSha256, extra.digest);
  for (const flags of [['--pr-url', url], ['--pr', '8', '--pr-url', url],
    ['--pr', '7', '--pr-url', url.replace(slug, 'other/widget')], ['--pr', '7', '--pr', '8']])
    assert.notEqual(cli(...flags).status, 0);
  blocked(JSON.parse(cli('--pr', '7').stdout), 'invalid_refusal_state');
}));

await test('autobuild status distinguishes a resolved stop from passing coverage', () => fixture(async f => {
  const { resolveIncident } = await import('./owner-terminal.mjs');
  const { huntStatus } = await import('../../autobuild/tool/lib/bughunt.mjs');
  const config = { root: f.repo, env: {}, bughuntBase: 'origin/main' };
  f.pass(f.a); f.pass(f.b);
  native.publishNativeRefusal(f.seed());
  blocked(huntStatus(config));
  resolveIncident(f.repo, native.readRefusalInventoryAtCommon(f.common)[0].digest, 'Owner decision');
  blocked(huntStatus(config), 'resolved_with_limitation');
  f.git('update-ref', 'refs/heads/main', f.b);
  assert.equal(huntStatus(config).disposition, 'pass');
}));

async function resolvedFixture(f, rewritten = false) {
  const { resolveIncident } = await import('./owner-terminal.mjs');
  const { saveRun } = await import('../../../core/skills/findings/findings.mjs');
  const pr = { kind: 'pr', pr: 7, label: 'PR #7', url };
  const head = rewritten ? f.b : f.a, mergeBase = f.git('rev-parse', 'origin/main');
  const t = { ...target(head), mergeBase, ...(rewritten ? pr : {}) };
  native.publishNativeRefusal(f.seed());
  const digest = rewritten ? native.publishAdditionalNativeRefusal(f.seed('rewrite', { ...t, head: f.a })).digest
    : native.readRefusalInventoryAtCommon(f.common)[0].digest;
  const decision = resolveIncident(f.repo, digest, 'Reviewed fixture');
  const key = 'ordinary', file = join(f.common, 'bughunt', key, 'ledger.json');
  const at = new Date(Date.parse(decision.at) + 1).toISOString();
  const input = { key, target: t, at, files: [], lenses: { routed: ['logic'] } };
  const result = { status: 'done', head, startedAt: at, findings: [], history: [{ node: 'impact' }, { node: 'hunt', lens: 'logic' }],
    routing: { lenses: ['logic'], skipped: [] }, coverage: [{ lens: 'logic', status: 'covered' }] };
  function save(patch = {}, intake = input) {
    const ledger = saveRun(emptyLedger(key), intake, { ...result, ...patch }, at);
    writeLedger(file, ledger); return ledger;
  }
  return { save, head, input, result, decision, file, mergeBase };
}

for (const format of ['sha1', 'sha256']) await test('ordinary exact full review after decision in ' + format, () => fixture(async f => {
  const { head, save, input, decision, file } = await resolvedFixture(f);
  const denied = () => blocked(f.status(head), 'resolved_with_limitation');
  for (const startedAt of [undefined, 'invalid', decision.at, '2020-01-01T00:00:00.000Z', '2999-01-01T00:00:00.000Z']) {
    save({ startedAt }, { ...input, at: startedAt }); denied();
  }
  // A result from another head is never saved at all (C6, r2 hunt), so it cannot stand for this one.
  assert.throws(() => save({ head: f.b }), /not the intake's/); denied();
  for (const patch of [{ startedAt: decision.at }, { status: 'escalate' }, { budgetStop: 'Verify' },
    { incremental: true }, { incomplete: true }, { history: [] }, { coverage: [] }, { coverage: [{ lens: 'logic', status: 'partial' }] }]) {
    save(patch); denied();
  }
  save({}, { ...input, target: { ...input.target, skipped: { operatorGlobs: ['*.txt'] } } }); denied();
  // A split hunt, even with its fill beside it, never stands in for the ordinary full hunt the decision requires.
  save({ coverage: [{ lens: 'logic', status: 'not_covered', assignedTo: 'claude', areas: 0 }], routing: { lenses: [], skipped: [], assigned: { logic: 'claude' } } });
  const fill = fillLedgerPath(dirname(file), head, 'claude');
  writeLedger(fill, { ...emptyLedger('ordinary'), target: input.target, status: 'done', runs: [{ status: 'done', head }],
    fill: { lenses: ['logic'], provider: 'claude' }, coverage: [{ lens: 'logic', status: 'covered', provider: 'claude' }] });
  denied(); fs.rmSync(dirname(dirname(fill)), { recursive: true });
  const done = save();
  assert.equal(f.status(head).disposition, 'pass');
  assert.equal(f.status(head).reviewRequired, false);
  blocked(f.status(f.merge), 'resolved_with_limitation');
  done.target = { ...done.target, head: f.b }; writeLedger(file, done); denied();
  const zero = { history: [{ node: 'impact' }], coverage: [], routing: { lenses: [], skipped: [] } };
  save(zero); denied();
  save(zero, { ...input, lenses: { routed: [] } });
  assert.equal(f.status(head).hunted, true);
  f.stub(fs, 'readdirSync', (list, path, ...args) => {
    if (path === join(f.common, 'bughunt')) throw new Error('listing unavailable');
    return list(path, ...args);
  });
  denied();
}, format));

await test('release and gate recognize the same rewritten PR without extending its review by branch', () => fixture(async f => {
  const { collectFacts } = await import('../../release/skills/release-pr/merge-facts.mjs');
  const { save, head, mergeBase } = await resolvedFixture(f, true);
  save();
  const facts = prUrl => collectFacts({ repo: f.repo, pr: 7, gh: args => {
    const view = { number: 7, headRefOid: head, baseRefName: 'main', baseRefOid: mergeBase, url: prUrl };
    // The final read of the facts (head and base with the base's tip), and the merge-queue read.
    if (args[0] === 'api' && args[3] === 'graphql' && args[5].includes('LastLook')) return { ok: true, stdout: JSON.stringify({ data: { repository: { pullRequest: { headRefOid: head, baseRefName: 'main', baseRef: { target: { oid: mergeBase } } } } } }) };
    if (args[0] === 'api' && args[3] === 'graphql') return { ok: true, stdout: JSON.stringify({ data: { repository: { pullRequest: { isMergeQueueEnabled: false } } } }) };
    const reply = args[0] === 'repo' ? { defaultBranchRef: { name: 'main' } } : args[0] === 'api' ? {} : args[1] === 'checks' ? [] : view;
    return { ok: true, stdout: JSON.stringify(reply) };
  } }).facts.hunt;
  assert.equal(f.status(head, { pr: 7, prUrl: url }).hunted, true);
  assert.equal(facts(url).hunted, true);
  assert.equal(facts(url.replace('acme', 'other')).hunted, false);
  f.git('read-tree', head); write(join(f.repo, 'README.md'), 'change'); f.git('add', 'README.md');
  const child = f.git('commit-tree', f.git('write-tree'), '-p', head, '-m', 'docs');
  assert.equal(f.status(child).hunted, false);
  blocked(f.status(child, { pr: 7, prUrl: url }), 'resolved_with_limitation');
}));

await test('ordinary graph reports intake time and incomplete stages', async () => {
  const { load, run } = await import('../../../scripts/workflow-harness.mjs');
  const { fn } = load(join(import.meta.dirname, '../workflows/bughunt-flow.js'));
  const intake = { at: new Date().toISOString(), target: { ...target(missing), mergeBase: 'a'.repeat(40) }, files: [], lenses: { routed: ['logic'] } };
  for (const impact of [null, { callers: [], protections: [], lenses: [] }]) {
    const { result } = await run(fn, { 'impact-mapper': [impact],
      hunter: [{ lens_token: 'logic-q4m7', findings: [], coverage: [{ status: 'clean', area: 'fixture' }] }] },
    { intake, prior: [], mode: 'discover', repo: '/fixture', tree: '/fixture', configDir: '/fixture', stateDir: '/fixture' });
    assert.equal(result.startedAt, intake.at);
    assert.equal(Boolean(result.incomplete), !impact);
  }
});

await test('intake guards both hosts and native dispatch rechecks the intake start time', () => fixture(async f => {
  const { resolveIncident } = await import('./owner-terminal.mjs');
  const repo = f.repo, prepare = (branch, at = new Date().toISOString()) => intake({ repo, branch, base: 'origin/main' }, at).doc;
  const stale = prepare('main');
  native.publishNativeRefusal(f.seed());
  assert.throws(() => prepare('main'), { code: 'NATIVE_HUNT_REFUSED' });
  const sibling = prepare('topic');
  assert.equal(sibling.target.head, f.b);
  const first = native.readRefusalInventoryAtCommon(f.common)[0].digest;
  const decision = resolveIncident(repo, first, 'Owner reviewed fixture');
  assert.throws(() => prepare('main', decision.at), invalid);
  const fresh = prepare('main', new Date(Date.parse(decision.at) + 1).toISOString());
  assert.equal(fresh.stateDir, stale.stateDir);
  assert.throws(() => intake({ repo, branch: 'main', base: 'origin/main', skip: ['*.txt'] }, fresh.at), invalid);
  const graph = () => cp.spawnSync(process.execPath, [join(import.meta.dirname, '../skills/bughunt/intake.mjs'),
    'graph-input', fresh.stateDir], { encoding: 'utf8' });
  assert.equal(graph().status, 0);
  write(join(fresh.stateDir, 'intake.json'), JSON.stringify(stale));
  assert.notEqual(graph().status, 0);
  assert.equal(review.automationBlock(repo, f.a).reviewRequired, true);
  assert.equal(review.automationBlock(repo, f.b), null);
  f.stub(fs, 'mkdirSync', (create, path, ...args) => {
    if (path.endsWith('/native.lock')) throw Object.assign(new Error('fixture stop'), { code: 'EEXIST' });
    return create(path, ...args);
  });
  for (const doc of [sibling, stale, fresh, { ...fresh, at: 'bad' },
    { ...fresh, target: { ...fresh.target, skipped: { operatorGlobs: ['*.js'] } } }]) {
    const stateDir = doc.stateDir;
    write(join(stateDir, 'intake.json'), JSON.stringify(doc));
    const run = async lockToken => {
      const logs = [], result = await runNativeHunt({ repo, stateDir, lockToken, processRunner: assert.fail, log: m => logs.push(m) });
      assert.equal(result.code, 12);
      assert.equal(result.outcome, undefined);
      if (doc === sibling || doc === fresh) assert.match(logs.join(' '), /native.lock/);
      else assert.equal(result.refusalCode, invalid.code);
    };
    await run(); await withNativeRepoLock(repo, run);
  }
  write(join(f.common, 'native-resolutions', first + '.json'), '{}');
  await assert.rejects(withNativeRepoLock(repo, assert.fail, () => target(f.b)), invalid);
}));

await test('host adoption retains each independent incident and repeats only its own record', () => fixture(async f => {
  for (const head of [f.a, f.b]) {
    const { repo, common } = f, { runDir, leaf } = f.seed(head, target(head));
    const stateDir = join(common, 'bughunt/fixture'), tree = join(stateDir, 'tree'); mkdir(tree, { recursive: true });
    const intakeFile = join(stateDir, 'intake.json'), resultFile = join(runDir, 'result.json'), protocol = join(runDir, leaf.id + '.jsonl');
    write(intakeFile, JSON.stringify({ version: 1, repo, stateDir, tree, key: 'fixture', target: target(head) }));
    write(resultFile, JSON.stringify({ status: 'escalate', reason: 'saved fixture', mode: 'discover', head, findings: [],
      added: [], merged: [], dropped: [], coverage: [], routing: null, impact: null, history: [] }));
    write(protocol, JSON.stringify({ type: 'turn.failed', error: { message: 'This content was flagged for possible cybersecurity risk.' } }) + '\n');
    const hash = path => native.nativeArtifactHash(read(path));
    const expected = { intakeSha256: hash(intakeFile), protocolSha256: hash(protocol), resultSha256: hash(resultFile) };
    await withNativeRepoLock(repo, lockToken => {
      const adopt = () => adoptNativeHuntRefusal({ repo, intakeFile, runDir, leaf, expected, lockToken });
      const saved = adopt(); assert.equal(saved.target.head, head); assert.deepEqual(adopt(), saved);
    }, () => target(head));
    blocked(f.status(head));
  }
  const records = native.readRefusalInventoryAtCommon(f.common);
  assert.deepEqual(records.map(r => r.refusal.target.head), [f.a, f.b]);
  assert.equal(f.status(f.a).refusalFile, f.file);
  assert.deepEqual(paths(f.status(f.b)), [f.extra(records[1].digest), null, null]);
}));

await test('without receipts intake errors stay ordinary and the scope size limit does not apply', () => fixture(async f => {
  const stateDir = join(f.repo, 'prepared'), file = join(stateDir, 'intake.json'), logs = [];
  mkdir(stateDir);
  const run = () => runNativeHunt({ repo: f.repo, stateDir, processRunner: assert.fail, log: m => logs.push(m) });
  await assert.rejects(run(), { code: 'ENOENT', path: file });
  write(file, '{');
  await assert.rejects(run(), SyntaxError);
  write(file, JSON.stringify({ key: 'fixture', target: target(f.a), padding: 'x'.repeat(8 * 1024 * 1024) }));
  // Stop at the next ordinary host read, without dispatching any work.
  write(join(stateDir, 'ledger.json'), '{');
  await assert.rejects(run(), /ledger\.json is not valid JSON/);
  assert.deepEqual(logs, []);
  native.publishNativeRefusal(f.seed());
  assert.equal((await run()).refusalCode, invalid.code);
}));

await test('autobuild logs the retained evidence location for each receipt type', async () => {
  const { refusalLog } = await import('../../autobuild/tool/lib/bughunt.mjs');
  const extra = refusalLog({ refusalSha256: 'a'.repeat(64), refusalFile: '/fixture/extra.json', statusFile: null, reportFile: null });
  assert.match(extra, /provider_refusal.*receipt=\/fixture\/extra\.json/);
  assert.doesNotMatch(extra, /status=|report=|null/);
  assert.match(refusalLog({ statusFile: 'status.json', reportFile: 'partial.md' }), /status=status\.json; report=partial\.md/);
});
