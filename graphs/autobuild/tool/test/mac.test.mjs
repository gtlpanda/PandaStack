import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { project, CLI } from '../test-fixtures/project.mjs';

const bin = mkdtempSync(join(tmpdir(), 'mac-client-'));
writeFileSync(join(bin, 'limactl'), '#!/bin/sh\nprintf "%s\\n" "$@"\nexit 17\n', { mode: 0o755 });
const mac = (...args) => spawnSync(process.execPath, [CLI, 'mac', ...args],
  { encoding: 'utf8', env: { ...process.env, PATH: bin + ':' + process.env.PATH } });

test('guest operations preserve Lima exit and do not consume the host registry', () => {
  for (const args of [['status','--all','--json'], ['stop','a'.repeat(32)],
    ['doctor','primary','--peer','other','--backend','codex'],
    ['run','example','--backend','claude','--no-wait']]) {
    const result = mac(...args);
    assert.equal(result.status, 17, result.stderr);
    assert.ok(result.stdout.endsWith('guest\n' + args.join('\n') + '\n'));
  }
});
test('rejects ambiguous guest selection before dispatch', () => {
  for (const args of [['stop','123'], ['shell','../bad'], ['run','abc'],
    ['doctor','one','--peer','one','--backend','codex'], ['run','one','--backend','bad'],
    ['run','one','--backend','claude','--backend','codex']]) {
    const result = mac(...args);
    assert.equal(result.status, 5, result.stderr);
    assert.equal(result.stdout, '');
  }
});
test('an isolated run without services cannot land in the host loop', () => {
  const result = spawnSync(process.execPath, [CLI,'run','--backend','claude','--require-sandbox'],
    { cwd: project(['F-1']), encoding: 'utf8' });
  assert.equal(result.status, 5, result.stderr);
  assert.match(result.stderr, /No host fallback/);
});

test('Mac help is available without starting a VM', () => {
  const result = mac('--help');
  assert.equal(result.status, 0);
  assert.match(result.stdout, /doctor NAME --peer NAME/);
});

test('failed guest import leaves the name available and successful import preserves history', () => {
  const root = project(['F-1']);
  const home = mkdtempSync(join(tmpdir(), 'mac-import-'));
  mkdirSync(join(home, 'projects'));
  const run = input => spawnSync('bash', [join(import.meta.dirname, '../mac/guest.sh'), 'import', 'first', 'autobuild'],
    { input, env: { ...process.env, HOME: home }, encoding: 'utf8' });
  const bundle = execFileSync('git', ['bundle', 'create', '-', 'refs/heads/autobuild'], { cwd: root });
  assert.notEqual(run('incomplete').status, 0);
  assert.deepEqual(readdirSync(join(home, 'projects')), []);
  const result = run(bundle);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, execFileSync('git', ['rev-parse','HEAD'], { cwd: root, encoding: 'utf8' }));
  assert.equal(run(bundle).status, 5);
  assert.deepEqual(readdirSync(join(home, 'projects')), ['first']);
});
