// Explicit integration test. Use only a fresh disposable Lima guest with no provider login.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { project, CLI } from '../test-fixtures/project.mjs';

const cli = (cwd, ...args) => execFileSync(process.execPath, [CLI, 'mac', ...args], { cwd, encoding: 'utf8' });
const guest = cmd => execFileSync('limactl', ['shell', '--workdir', '/home', 'pandastack', '--',
  'bash', '-c', 'cd "$HOME" && ' + cmd], { encoding: 'utf8' });
const status = () => JSON.parse(cli(undefined, 'status', '--all', '--json'));

test('Mac client runs two independent databases, queues a third, stops by ID and exports', async t => {
  assert.equal(process.env.PANDASTACK_DISPOSABLE_MAC_TEST, '1');
  assert.deepEqual(status(), []);
  guest('test ! -e .claude && test ! -e .codex && test ! -e .config/pandastack/launch.sh');
  const prefix = 'mac' + randomUUID().slice(0, 8);
  const rows = () => status().filter(row => row.root.includes('/projects/' + prefix));
  const roots = [];
  const launch = id => {
    const name = prefix + id;
    const backend = id === 1 ? 'codex' : 'claude';
    const root = project(['F-1']);
    roots.push(root);
    const config = JSON.parse(readFileSync(root + '/autobuild.json'));
    Object.assign(config, {
      [backend + 'Bin']: '/project/tests/session', bughunt: false, sandbox: { memory: '1g', diskGiB: 1 },
      services: [{ name: 'postgres', image: 'docker.io/pgvector/pgvector:pg17',
        env: { POSTGRES_PASSWORD: 'disposable' }, args: ['postgres', '-p', '55462'], listen: 55462,
        ready: ['pg_isready', '-h', '127.0.0.1', '-p', '55462', '-U', 'postgres'] }],
      gate: [{ name: 'private state', command: `test "$(PGPASSWORD=disposable psql -XqAt -h 127.0.0.1 -p 55462 -U postgres -c 'select id from marker')" = ${id} && test "$(cat /tmp/marker)" = ${id}` }],
    });
    writeFileSync(root + '/autobuild.json', JSON.stringify(config));
    writeFileSync(root + '/tests/session', `#!/bin/bash
set -eu
PGPASSWORD=disposable psql -h 127.0.0.1 -p 55462 -U postgres -v ON_ERROR_STOP=1 -c 'create table marker(id int); insert into marker values(${id})'
echo ${id} >/tmp/marker
touch logs/ready
until test -f logs/go; do sleep .2; done
export FAKE_CLAUDE_SCRIPT=/project/.harness-script.json
echo '[{"build":"F-1"}]' > "$FAKE_CLAUDE_SCRIPT"
exec node /kit/graphs/autobuild/tool/test-fixtures/fake-${backend}.mjs "$@"
`, { mode: 0o755 });
    execFileSync('git', ['add', '-A'], { cwd: root });
    execFileSync('git', ['commit', '-qm', 'fixture'], { cwd: root });
    cli(root, 'import', name);
    guest(`git -C projects/${name} config user.name Fixture && git -C projects/${name} config user.email test@example.com`);
    const child = spawn(process.execPath, [CLI, 'mac', 'run', name, '--backend', backend], { stdio: 'inherit' });
    return new Promise(resolve => child.once('exit', resolve));
  };
  t.after(() => { for (const row of rows()) cli(undefined, 'stop', row.id); });
  async function until(predicate) {
    for (let i = 0; i < 90; i++) {
      if (predicate()) return;
      await sleep(500);
    }
    assert.fail('Timed out waiting for the Mac guest');
  }
  const ready = id => guest(`if test -f projects/${prefix}${id}/logs/ready; then echo ready; fi`).trim() === 'ready';
  const first = launch(1), second = launch(2);
  await until(() => ready(1) && ready(2));
  const third = launch(3);
  await until(() => rows().length === 3);
  assert.equal(rows().filter(row => row.status === 'running').length, 2);
  const target = rows().find(row => row.root.endsWith(prefix + '2'));
  cli(undefined, 'stop', target.id);
  assert.equal(await second, 130);
  await until(() => ready(3));
  guest(`touch projects/${prefix}1/logs/go projects/${prefix}3/logs/go`);
  assert.deepEqual(await Promise.all([first, third]), [0, 0]);
  assert.deepEqual(rows(), []);
  cli(roots[0], 'export', prefix + '1', 'result.bundle');
  execFileSync('git', ['bundle', 'verify', 'result.bundle'], { cwd: roots[0] });
  const tip = guest(`git -C projects/${prefix}1 rev-parse HEAD`).trim();
  assert.notEqual(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: roots[0], encoding: 'utf8' }).trim(), tip);
  assert.equal(execFileSync('git', ['bundle','list-heads','result.bundle','HEAD'],
    { cwd: roots[0], encoding: 'utf8' }).trim(), tip + ' HEAD');
});
