import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const script = join(import.meta.dirname, '../mac/guest.sh');

// An installed guest kit from before --site-qa-browser: it supports --require-sandbox
// but its cli.mjs never checks the site QA flag, so it would ignore it.
function olderGuest(t) {
  const home = mkdtempSync(join(tmpdir(), 'mac-guest-kit-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const tool = join(home, 'kit/graphs/autobuild/tool');
  mkdirSync(join(tool, 'lib'), { recursive: true });
  mkdirSync(join(tool, 'bin'), { recursive: true });
  mkdirSync(join(home, 'projects/first'), { recursive: true });
  writeFileSync(join(tool, 'lib/cli.mjs'),
    'if (args.includes("--require-sandbox")) { console.error("FAIL isolated runs require nonempty services. No host fallback."); }\n');
  const record = join(home, 'invoked');
  writeFileSync(join(tool, 'bin/autobuild'),
    `#!/bin/sh\nprintf '%s\\n' "$@" > "$HOME/invoked"\nexit 0\n`, { mode: 0o755 });
  return { home, record, tool };
}

const guest = (home, ...args) => spawnSync('bash', [script, ...args],
  { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home } });

test('an older guest kit still runs ordinary sandbox requests', t => {
  const { home, record } = olderGuest(t);
  const result = guest(home, 'run', 'first', '--backend', 'codex');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(record, 'utf8'), 'run\n--backend\ncodex\n--require-sandbox\n');
});

test('an older guest kit refuses --site-qa-browser instead of silently dropping it', t => {
  const { home, record } = olderGuest(t);
  const result = guest(home, 'run', 'first', '--backend', 'codex', '--site-qa-browser');
  assert.equal(result.status, 5, 'BUGHUNT-F1 guest.sh must refuse an unsupported site QA flag');
  assert.equal(existsSync(record), false);
  assert.equal(result.stderr.trim(), 'Guest kit does not support --site-qa-browser; update the guest kit (see MAC.md)');
});

test('the current guest kit receives the site QA flag and the sandbox requirement', t => {
  const { home, record, tool } = olderGuest(t);
  writeFileSync(join(tool, 'lib/cli.mjs'), readFileSync(join(import.meta.dirname, '../lib/cli.mjs')));
  const result = guest(home, 'run', 'first', '--site-qa-browser', '--backend', 'codex');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(record, 'utf8'), 'run\n--site-qa-browser\n--backend\ncodex\n--require-sandbox\n');
});
