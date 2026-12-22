// Disposable repositories, inert metadata and a fake GitHub response only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CLI, project } from '../test-fixtures/project.mjs';
import { gateDecision } from '../../../hunt/skills/bughunt/gate.mjs';
import { reviewStatus } from '../../../hunt/skills/bughunt/review-status.mjs';
import { nativeCommonDirectory, publishNativeRefusal, publishNativePartialStatus } from '../../../hunt/skills/bughunt/native-status.mjs';

function fixture() {
  const repo = project(['F-1']);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  const base = git('rev-parse', 'HEAD');
  git('branch', 'main');
  git('update-ref', 'refs/remotes/origin/main', base);
  writeFileSync(join(repo, 'feature.js'), 'export default 42\n');
  git('add','feature.js');
  git('commit','-qm','feature');
  const head = git('rev-parse', 'HEAD');
  const common = nativeCommonDirectory(repo);
  const runDir = join(common, 'bughunt/fixture/native/sample');
  mkdirSync(runDir, { recursive: true });
  const target = { kind: 'branch', label: 'fixture', base: 'main', mergeBase: base, head };
  writeFileSync(join(common, 'bughunt/fixture/ledger.json'), JSON.stringify({
    version: 1, key: 'fixture', target, findings: [], coverage: [], routing: null, status: 'done', reason: null,
    runs: [{ at: '2026-11-07T00:00:00Z', mode: 'discover', head, status: 'done' }],
  }));
  const review = () => reviewStatus(repo, 'HEAD', { base: 'main' });
  assert.equal(review().disposition, 'pass');
  const leaf = { id: '001-impact-mapper', role: 'impact-mapper', label: 'fixture' };
  const reference = { path: 'bughunt/fixture/native/sample/001-impact-mapper.jsonl', bytes: 1, sha256: 'a'.repeat(64) };
  const publish = () => publishNativeRefusal({ common, runDir, intake: { target: { ...target, head: base } },
    leaf, protocol: { ...reference, event: 'error', line: 1 } });
  return { repo, common, runDir, head, base, review, publish, leaf, reference };
}

test('a saved stop survives a new head and takes priority over an otherwise passing ledger', () => {
  const f = fixture();
  const receipt = f.publish();
  const file = join(f.common,'native-hunt-refusal.json');
  const original = readFileSync(file);
  assert.equal(f.review().reportState, 'pending');
  publishNativePartialStatus(receipt, [{ ...f.leaf, state:'blocked', protocol:f.reference, output:null }]);
  const status = f.review();
  assert.equal(status.blocked, true);
  assert.equal(status.retryable, false);
  assert.equal(status.hunted, false);
  assert.equal(status.refusedHead, f.base);
  assert.equal(status.head, f.head);
  assert.equal(status.reportState, 'current');
  assert.equal(status.provisional.counts.blocked, 1);
  const gh = join(f.common, 'fake-gh');
  const pr = { number: 42, baseRefName:'main', headRefOid:f.head, headRefName:'autobuild' };
  writeFileSync(gh, `#!/bin/sh\necho '${JSON.stringify(pr)}'\n`, {mode:0o700});
  const env = { ...process.env, PANDASTACK_GATE_GH: gh, PANDASTACK_REVIEW_GATE: '1' };
  for (const cmd of ['gh pr create --base main', 'gh pr merge 42']) {
    const message = gateDecision(cmd, f.repo, { env });
    assert.match(message, /Provider refusal.*Do not retry/);
    assert.doesNotMatch(message, /Run .*bughunt|PANDASTACK_REVIEW_GATE=0/);
  }
  const output = execFileSync(process.execPath, [CLI, 'status'], { cwd:f.repo, encoding:'utf8' });
  assert.match(output, /review coverage: blocked/);
  assert.ok(output.includes(status.reportFile));
  writeFileSync(status.reportFile, 'stale');
  assert.equal(f.review().reportState, 'stale');
  writeFileSync(status.statusFile, '{}');
  assert.equal(f.review().reportState, 'unavailable');
  assert.equal(f.review().retryable, false);
  assert.deepEqual(readFileSync(file), original);
});

test('unreadable receipt data cannot restore a cached pass', () => {
  const f = fixture();
  writeFileSync(join(f.common,'native-hunt-refusal.json'), '{}');
  assert.equal(f.review().kind, 'invalid_refusal_state');
  assert.equal(f.review().retryable, false);
  assert.equal(f.review().hunted, false);
});
