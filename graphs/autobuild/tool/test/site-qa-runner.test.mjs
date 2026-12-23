// Exercise the actual supervisor without a pod, credentials, or provider.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLI, KIT, project } from '../test-fixtures/project.mjs';

test('site QA changes exactly one runner argument across hunt and delivery modes', () => {
  execFileSync('python3', ['-I', '-B', '-c', String.raw`
import itertools, json, os, tempfile
from pathlib import Path
from types import SimpleNamespace
from importlib.util import spec_from_file_location, module_from_spec
spec = spec_from_file_location("supervisor", "lib/supervisor.py")
s = module_from_spec(spec)
spec.loader.exec_module(s)
calls = []
def record(*args):
    calls.append(list(args))
    return SimpleNamespace(stdout="runner")
s.engine = record
with tempfile.TemporaryDirectory() as temp:
    root = Path(temp).resolve()
    (root / ".git").mkdir()
    os.environ.clear()
    os.environ["HOME"] = str(root)
    inner = "/kit/graphs/autobuild/tool/lib"
    for hunt, mode, doctor in itertools.product([False, True], ["full", "pr-first"], [False, True]):
        launch = {"AUTOBUILD_BACKEND":"codex", "AUTOBUILD_DELIVERY_MODE":mode}
        data = dict(root=str(root), hunt=hunt, launch=launch, limits={}, expectedBranch="main",
                    doctor=doctor, sandbox={"checks":{"browser":["chromium"]}},
                    services=[dict(name="db", image="postgres", listen=5432, ready=["true"])])
        access = "ro" if doctor else "rw"
        baseline = ["create", "--pod", "ab-t", "--name", "ab-t-runner", "--label", "io.pandastack.autobuild=t",
            "--pull=never", "--image-volume=ignore", "--log-driver=none", "--user", f"{os.getuid()}:{os.getgid()}",
            "--volume", f"{s.STATE}/t.sock:/run/autobuild.sock:ro", "--workdir", "/project",
            "--volume", f"{root}:/project:{access}", "--tmpfs", "/tmp:rw,exec", "--tmpfs", "/home/build:rw,mode=1777",
            "--env", "HOME=/home/build", "--env", f"AUTOBUILD_BUGHUNT={int(hunt)}",
            "--env", "AUTOBUILD_CLI=" + inner + "/cli.mjs", "--cap-drop=ALL", "--security-opt=no-new-privileges"]
        if hunt and mode == "full":
            baseline.append("--security-opt=unmask=/proc/*")
        for item in ("graphs", "core", "scripts", "agent-config.json"):
            baseline.extend(["--volume", f"{s.KIT / item}:/kit/{item}:ro"])
        baseline.extend(["--entrypoint", "node", "localhost/autobuild-node24:1", inner + "/runner.mjs",
                         json.dumps(launch), "{}", "main", "doctor" if doctor else "run"])
        for override in [{}, {"siteQaBrowser":False}, {"siteQaBrowser":True}]:
            request = {**data, **override}
            if override.get("siteQaBrowser") and not doctor and (not hunt or mode != "full"):
                try:
                    s.validate(request)
                except ValueError as error:
                    assert "--site-qa-browser needs hunts enabled and delivery mode full" in str(error)
                else:
                    raise AssertionError(("incompatible request accepted", hunt, mode))
            elif not (doctor and override.get("siteQaBrowser")):
                s.validate(request)
            s.runner(request, root, "t")
            expected = baseline.copy()
            if not doctor and hunt and mode == "full" and override.get("siteQaBrowser"):
                expected.insert(expected.index("--cap-drop=ALL")+1, "--cap-add=SYS_CHROOT")
            assert calls == [expected], (hunt, mode, doctor, override, calls)
            calls.clear()
        for invalid in [dict(data, siteQaBrowser=v) for v in [1, "true", None]] + [
            dict(data, doctor=True, siteQaBrowser=True), dict(data, sandbox={"siteQaBrowser": True})]:
            try:
                s.validate(invalid)
            except ValueError:
                continue
            raise AssertionError("invalid site QA request accepted")
`], { cwd: KIT });
});

test('only the explicit run flag enables the supervisor request', t => {
  const bin = mkdtempSync(join(tmpdir(), 'site-qa-launch-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(join(bin, 'python3'), '#!/bin/sh\ncat\n', { mode: 0o755 });
  const request = args => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { sandbox } from './lib/sandbox.mjs';
    Object.defineProperty(process, 'platform', { value: 'linux' });
    await sandbox({ services: [], siteQaBrowser: true, browser: { runner: 'playwright' } }, ${JSON.stringify(args)}, 'main');
  `], { cwd: KIT, env: { PATH: bin + ':' + process.env.PATH, SITE_QA_CHROMIUM_SPIKE: '1' } }));
  assert.equal(request([]).siteQaBrowser ?? false, false);
  assert.equal(request(['--site-qa-browser']).siteQaBrowser, true);
  writeFileSync(join(bin, 'limactl'), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
  const args = ['run', 'example', '--backend', 'codex', '--site-qa-browser'];
  const result = spawnSync(process.execPath, [CLI, 'mac', ...args], { env: { PATH: bin + ':' + process.env.PATH }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.endsWith('guest\n' + args.join('\n') + '\n'));
});

test('site QA rejects host fallback and doctor', t => {
  const cwd = project(['F-1']);
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const command of ['run', 'doctor']) {
    const result = spawnSync(process.execPath, [CLI, command, '--backend', 'claude', '--site-qa-browser'],
      { cwd, env: { PATH: process.env.PATH, HOME: cwd }, encoding: 'utf8' });
    assert.equal(result.status, 5, result.stderr);
    assert.match(result.stderr, command === 'run' ? /No host fallback/ : /only available for sandbox runs/);
  }
});

for (const [hunt, mode] of [['0', 'full'], ['1', 'pr-first'], ['0', 'pr-first']]) {
  test(`site QA refuses hunts=${hunt} and delivery mode ${mode} before launch`, t => {
    const cwd = project(['F-1']);
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const result = spawnSync(process.execPath,
      [CLI, 'run', '--backend', 'claude', '--site-qa-browser', '--delivery-mode', mode],
      { cwd, env: { PATH: process.env.PATH, HOME: cwd, AUTOBUILD_BUGHUNT: hunt }, encoding: 'utf8' });
    assert.equal(result.status, 5, result.stderr);
    assert.match(result.stderr, /--site-qa-browser needs hunts enabled and delivery mode full/);
  });
}
