// Which pull request and which commit the gate and `review-status` answer for: the PR must be the checkout's own, its number
// canonical, and a head, base or ledger folder that cannot be read is never a covered one.
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from '../../../scripts/workflow-harness.mjs';
import { emptyLedger, writeLedger } from '../../../core/skills/findings/findings.mjs';
import * as review from '../skills/bughunt/review-status.mjs';
import { nativeCommonDirectory } from '../skills/bughunt/native-status.mjs';
import { gateDecision } from '../skills/bughunt/gate.mjs';
const { readFileSync: read, writeFileSync: write, mkdirSync: mkdir, realpathSync: real } = fs;
const slug = 'acme/widget', url = `https://github.com/${slug}/pull/7`, missing = 'f'.repeat(40);
const invalidRequest = s => assert.deepEqual([s.blocked, s.kind, s.hunted], [true, 'invalid_request', false]);
function noRedirects() { for (const key of ['GIT_DIR', 'GIT_COMMON_DIR']) assert.equal(Object.hasOwn(process.env, key), false); }
async function fixture(work) {
  const env = process.env, restores = []; let repo;
  process.env = { PATH: env.PATH, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' };
  try {
    noRedirects(); repo = fs.mkdtempSync(join(real(tmpdir()), 'gate-pr-identity-'));
    const git = (...args) => cp.execFileSync('git', ['-C', repo, '-c', 'core.hooksPath=/dev/null',
      '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main'); const common = join(real(repo), '.git');
    assert.deepEqual([nativeCommonDirectory(repo), real(common)], [common, common]);
    function commit(file, ...parents) {
      if (parents.length) git('read-tree', parents.at(-1)); write(join(repo, file), file); git('add', file);
      return git('commit-tree', git('write-tree'), '-m', file, ...parents.flatMap(p => ['-p', p]));
    }
    const base = commit('base.js'), a = commit('a.js', base), b = commit('b.js', base);
    const docs = commit('README.md', base); git('remote', 'add', 'origin', 'https://github.com/' + slug);
    for (const [ref, head] of [['heads/main', a], ['remotes/origin/main', base], ['heads/topic', b], ['remotes/origin/topic', a]]) git('update-ref', `refs/${ref}`, head);
    const status = (head, options) => review.reviewStatus(repo, head, { base, ...options });
    return await work({ git, repo, common, a, b, docs, status, pass(head) {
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

await test('merge lookup uses validated repository and pinned PR identity', () => fixture(f => {
  f.pass(f.b);
  const [gh, log, response] = ['gh', 'lookup', 'response'].map(name => join(f.repo, name)), ambient = 'other/widget';
  write(gh, `#!${process.execPath}
const fs = require('node:fs'), args = process.argv.slice(2), env = process.env.GH_REPO, index = args.indexOf('--repo');
const checkout = () => new URL(require('node:child_process').execFileSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim()).pathname.slice(1);
const repo = index < 0 ? env ?? checkout() : args[index + 1], response = JSON.parse(fs.readFileSync('response'));
fs.writeFileSync('lookup', JSON.stringify({ args, env, repo })); if (!response) process.exit(1);
console.log(JSON.stringify(repo === '${slug}' ? response : { ...response, url: 'https://github.com/' + repo + '/pull/7' }));`, { mode: 0o700 });
  process.env.GH_REPO = ambient; const pr = { number: 7, headRefOid: f.a, // its own head has no hunt; the one the command pins has
    baseRefName: 'main', url }, merge = `gh pr merge 7 --match-head-commit ${f.b}`;
  const lookup = /could not read the PR/, wrong = /other than this checkout/;
  for (const [command, session, child, explicit = null, reply = pr, expected = null] of [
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
  }
}));

await test('a docs-only draft opens without a hunt, a code PR does not, and an unknown head or base is neither docs nor hunted', () => fixture(f => {
  write(join(f.repo, 'autobuild.json'), '{"deliveryMode":"pr-first"}'); const decide = flags => gateDecision('gh pr create --head topic ' + flags, f.repo);
  assert.deepEqual([f.status(f.docs).docsOnly, decide('--draft'), f.status(f.b).hunted], [true, null, false]);
  assert.match(decide(''), /no finished \/bughunt/);
  const unknown = f.status(missing), base = f.status(f.a, { base: missing });
  assert.deepEqual([unknown.hunted, unknown.docsOnly, base.hunted, base.baseMissing], [false, false, false, true]);
}));

await test('reject noncanonical PR inputs before coverage and normalize safe digits', () => fixture(f => {
  f.pass(f.b);
  for (const pr of ['0x7', ' 7', '7 ', '07', '7.0', '1e1', '9007199254740992', 7n, '', 0, -1, 1.5, true])
    invalidRequest(f.status(f.b, { pr }));
  const key = 'pr-7', head = f.b;
  writeLedger(join(f.common, 'bughunt', key, 'ledger.json'), {
    ...emptyLedger(key), target: { head, pr: 7 }, status: 'done', runs: [{ head, status: 'done' }],
  });
  for (const pr of [7, '7']) assert.equal(f.status(head, { pr, base: null }).key, key);
  assert.equal(f.status(f.b, { pr: 8 }).disposition, 'pass');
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

await test('a hunt folder that cannot be listed is a refusal, never a covered head', () => fixture(f => {
  f.pass(f.b); f.pass(f.a);
  assert.equal(gateDecision('gh pr create --head topic', f.repo), null);
  f.stub(fs, 'readdirSync', (list, path, ...args) => {
    if (path === join(f.common, 'bughunt')) throw new Error('ledger unavailable');
    return list(path, ...args);
  });
  assert.match(gateDecision('gh pr create --head topic', f.repo), /cannot read/i);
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
        assert.ok(!reason.includes(marker));
      }
    }
  }
  for (const suffix of [' -R https://' + userInfo + '@other.example/acme/widget',
    ' -R acme/widget --repo https://' + userInfo + '@other.example/acme/widget'])
    assert.ok(!decide(suffix).includes(marker));
}));

await test('review CLI accepts only checkout-bound PR URLs', () => fixture(f => {
  f.pass(f.b);
  function cli(...args) {
    return cp.spawnSync(process.execPath, [join(import.meta.dirname, '../skills/bughunt/review-status.mjs'),
      'status', '--repo', f.repo, '--head', f.b, ...args], { encoding: 'utf8' });
  }
  const ok = cli('--pr', '7', '--pr-url', url);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).disposition, 'pass');
  for (const flags of [['--pr-url', url], ['--pr', '8', '--pr-url', url],
    ['--pr', '7', '--pr-url', url.replace(slug, 'other/widget')], ['--pr', '7', '--pr', '8']])
    assert.notEqual(cli(...flags).status, 0);
  assert.equal(JSON.parse(cli('--pr', '7').stdout).disposition, 'pass');
  invalidRequest(JSON.parse(cli('--pr', '07').stdout));
}));
