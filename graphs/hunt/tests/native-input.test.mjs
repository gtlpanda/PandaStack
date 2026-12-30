// What a native hunt accepts from outside its own process: the provider's protocol lines, and files in the Git directory.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from '../../../scripts/workflow-harness.mjs';
import { readCodexResult } from '../../autobuild/tool/lib/codex.mjs';
import { classifyOutcome } from '../../../core/skills/native-runtime/limits.mjs';
import { assertNativeData, readNativeArtifact } from '../skills/bughunt/native-status.mjs';

const message = 'This content was flagged for possible cybersecurity risk.';
const events = rows => rows.map(r => JSON.stringify(r)).join('\n') + '\n';
const invalid = { code: 'NATIVE_STATE_INVALID' };
function fixture(fn) {
  const common = mkdtempSync(join(tmpdir(), 'native-input-'));
  try { return fn({ common, file: join(common, '001-impact-mapper.jsonl') }); }
  finally { rmSync(common, { recursive: true, force: true }); }
}

await test('a provider decline is read from the exact protocol slots, first line and sticky outcome', () => fixture(({ file }) => {
  writeFileSync(file, '\n' + events([null, { type: 'error', message: message + ' ignored tail' }, { type: 'turn.failed', error: { message } }, { type: 'turn.completed' }]));
  const result = readCodexResult(file);
  assert.deepEqual(result.providerRefusal, { kind: 'provider_refusal', retryable: false, event: 'error', line: 3 });
  assert.equal(result.is_error, true); assert.doesNotMatch(result.result, /ignored tail/);
  assert.equal(classifyOutcome({ result, text: 'overloaded', stopFailure: { error: 'rate_limit' } }).kind, 'provider_refusal');
}));
await test('nested or near-match text is not a decline; ordinary terminal ordering survives', () => fixture(({ file }) => {
  for (const row of [{ type: 'error', error: { message } }, { type: 'turn.failed', message }, { type: 'error', message: 'quote ' + message }, { type: 'error', message: message.toLowerCase() }, { type: 'item.completed', item: { type: 'agent_message', text: message } }]) {
    writeFileSync(file, events([row, { type: 'turn.completed' }]));
    const r = readCodexResult(file); assert.equal(r.providerRefusal, undefined); assert.equal(r.subtype, 'success');
  }
  writeFileSync(file, events([{ type: 'turn.completed' }, { type: 'error', message: 'ordinary failure' }]));
  assert.equal(readCodexResult(file).is_error, true);
  assert.equal(classifyOutcome({ result: { result: message } }).kind, 'normal');
}));
await test('a file is read only when it is a regular file within its limit, reached through no link', () => fixture(({ common }) => {
  const at = name => join(common, 'bughunt', name);
  mkdirSync(at('dir'), { recursive: true });
  assert.equal(readNativeArtifact(common, 'bughunt/none', 10, { absent: true }), null);
  assert.throws(() => readNativeArtifact(common, 'bughunt/none', 10), invalid);
  writeFileSync(at('full'), '0123456789');
  assert.equal(readNativeArtifact(common, 'bughunt/full', 10).toString(), '0123456789');
  symlinkSync('full', at('link')); symlinkSync('dir', at('linked')); writeFileSync(at('dir/file'), 'x');
  assert.equal(spawnSync('mkfifo', [at('pipe')]).status, 0);
  for (const [path, limit] of [['bughunt/full', 9], ['bughunt/dir', 10], ['bughunt/link', 10], ['bughunt/linked/file', 10], ['bughunt/pipe', 10],
    ['../full', 10], ['bughunt/../bughunt/full', 10], ['/etc/hostname', 10], ['', 10], [null, 10], ['bughunt//full', 10], ['bughunt/fu\nll', 10]]) {
    assert.throws(() => readNativeArtifact(common, path, limit, { absent: true }), invalid, String(path));
  }
}));
await test('only plain, bounded JSON values are accepted, and checking them runs no accessor or proxy hook', () => {
  let hooks = 0;
  const getter = Object.defineProperty({}, 'leaves', { enumerable: true, get() { hooks++; return []; } });
  const proxy = new Proxy({}, { ownKeys() { hooks++; return []; }, getPrototypeOf() { hooks++; return Object.prototype; } });
  const cycle = {}; cycle.self = cycle;
  assertNativeData({ a: [1, 'x', null, true, { b: {} }] });
  for (const bad of [getter, proxy, { proxy }, cycle, new Date(), 1.5, undefined, () => {}, Array(1001).fill(null), Array(3), 'x'.repeat(1048577), { [Symbol('s')]: 1 }]) {
    assert.throws(() => assertNativeData(bad), invalid);
  }
  assert.equal(hooks, 0);
});
