// Offline checks of tools/lima-fixture.py. They use the real supervisor and a recording engine: no VM, container or browser.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { gitEnv } from '../../hunt/skills/bughunt/git-env.mjs'

const tool = fileURLToPath(new URL('../tools/lima-fixture.py', import.meta.url))
const prelude = String.raw`
import json, os, sys, tempfile
from copy import deepcopy
from pathlib import Path
from types import SimpleNamespace as NS
from importlib.util import spec_from_file_location, module_from_spec
spec = spec_from_file_location("lima_fixture", sys.argv[1])
t = module_from_spec(spec); spec.loader.exec_module(t)
TOKEN = "a" * 32
def refuses(run, text):
    try: run()
    except ValueError as error: assert text in str(error), (text, str(error))
    else: raise AssertionError("accepted: " + text)
temp = tempfile.TemporaryDirectory()
base = Path(temp.name).resolve(); project = base / "project"; home = base / "home"
(project / ".git").mkdir(parents=True); home.mkdir()
`
const python = (body, extra = {}) => execFileSync('python3', ['-I', '-B', '-c', prelude + body, tool], { encoding: 'utf8', env: { ...gitEnv(), ...extra } })

test('the real runner supplies every container option; only the command differs', () => {
  python(String.raw`
s = t.load_supervisor(home)
argv = t.capture(s, project, TOKEN, home)
final, delta = t.replace_command(argv)
cut = argv.index(t.IMAGE) + 1
assert final[:cut] == argv[:cut] and argv[cut] == s.INNER + "/runner.mjs"
assert delta == {"removed": argv[cut:], "added": final[cut:]} and final[cut:] == ["-e", t.PROGRAM]
t.check_argv(argv, s, project, TOKEN)
for needed in ["--cap-drop=ALL", "--cap-add=SYS_CHROOT", "--security-opt=no-new-privileges", "--security-opt=unmask=/proc/*", "--pull=never"]:
    assert argv.count(needed) == 1, needed
assert "ab-" + TOKEN in argv and f"{project}:/project:rw" in argv
`)
})

test('a login file, provider key or second engine call never reaches a container', () => {
  python(String.raw`
os.environ.update(OPENAI_API_KEY="x", CODEX_API_KEY="x", CODEX_HOME=str(base / "codex"), ANTHROPIC_API_KEY="x")
(base / "codex").mkdir(); (base / "codex/auth.json").write_text("{}")
before = dict(os.environ)
s = t.load_supervisor(home)
argv = t.capture(s, project, TOKEN, home)
assert dict(os.environ) == before, "the caller's environment is restored"
assert "autobuild-login" not in " ".join(argv) and "--secret" not in argv
(home / ".codex").mkdir(); (home / ".codex/auth.json").write_text("{}")
refuses(lambda: t.capture(s, project, TOKEN, home), "private home is not empty")
real = s.runner
for extra in [lambda: s.engine("secret", "create", "x"), lambda: s.engine("create", "again")]:
    s.runner = lambda *a: (real(*a), extra())
    refuses(lambda: t.capture(s, project, TOKEN, base / "empty"), "unexpected engine call")
`)
})

test('each missing or added protection is refused', () => {
  python(String.raw`
s = t.load_supervisor(home); argv = t.capture(s, project, TOKEN, home)
check = lambda a: t.check_argv(a, s, project, TOKEN)
for item in ["--cap-drop=ALL", "--cap-add=SYS_CHROOT", "--security-opt=no-new-privileges", "--security-opt=unmask=/proc/*", "--pull=never"]:
    refuses(lambda: check([a for a in argv if a != item]), "runner options")
at = argv.index("--cap-drop=ALL")
for extra in [["--cap-add=SYS_ADMIN"], ["--cap-add=SYS_CHROOT"], ["--privileged"], ["--security-opt=seccomp=unconfined"], ["--pid=host"],
              ["--network=host"], ["--secret", "k,type=env"], ["--volume", "/x:/run/autobuild-login:ro"], ["--env", "OPENAI_API_KEY=x"], ["--user", "0:0"]]:
    refuses(lambda: check(argv[:at] + extra + argv[at:]), "runner options")
for old, new in [(":/kit/core:ro", ":/kit/core:rw"), (f"{os.getuid()}:{os.getgid()}", "0:0"), (t.IMAGE, "localhost/other:1")]:
    refuses(lambda: check([a.replace(old, new) for a in argv]), "runner options")
`)
})

test('the created container must match before it starts', () => {
  python(String.raw`
s = t.load_supervisor(home); argv = t.capture(s, project, TOKEN, home)
good = t.expected_container(argv, TOKEN)
t.check_container(deepcopy(good), argv, TOKEN)
for path, value in [(("HostConfig", "Privileged"), True), (("EffectiveCaps",), []), (("HostConfig", "PidMode"), "host"), (("HostConfig", "Devices"), ["/dev/kvm"]),
                    (("BoundingCaps",), ["CAP_SYS_CHROOT", "CAP_SETUID"]), (("HostConfig", "SecurityOpt"), []), (("Config", "User"), "0:0"),
                    (("Config", "Labels"), {}), (("Mounts",), good["Mounts"][1:]), (("State", "Status"), "running")]:
    bad = deepcopy(good); node = bad
    for key in path[:-1]: node = node[key]
    node[path[-1]] = value
    refuses(lambda: t.check_container(bad, argv, TOKEN), "container")
    del node[path[-1]]
    refuses(lambda: t.check_container(bad, argv, TOKEN), "container")
`)
})

test('both checkouts must be the reviewed commit without local changes', () => {
  python(String.raw`
import subprocess as sp
def git(*args): return sp.run(["git", "-C", str(project), "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "core.hooksPath=/dev/null",
    "-c", "commit.gpgsign=false", *args], check=True, capture_output=True, text=True).stdout.strip()
modules = project / t.MODULES; modules.parent.mkdir(parents=True); (modules.parent / "package.json").write_text("{}")
git("init", "-q"); git("add", "-A"); git("commit", "-qm", "base"); head = git("rev-parse", "HEAD")
modules.mkdir(); (modules / "installed").write_text("")
t.check_checkout(project, head)
refuses(lambda: t.check_checkout(project, "b" * 40), "is not at")
os.environ.update(GIT_DIR=str(base / "other.git"), GIT_WORK_TREE=str(base))  # The caller's Git variables name another repository.
t.check_checkout(project, head)
for key in ("GIT_DIR", "GIT_WORK_TREE"): del os.environ[key]
(project / "extra").write_text(""); refuses(lambda: t.check_checkout(project, head), "local changes")
`)
})

test('cleanup touches only this run, on success and on failure', () => {
  python(String.raw`
s = t.load_supervisor(home)
for failing in [None, "pod create", "create", "inspect", "drift", "start"]:
    calls = []
    def podman(*args, **kw):
        calls.append(args)
        if failing and " ".join(args).startswith(failing): raise ValueError("engine failed")
        if args[0] == "inspect":
            seen = t.expected_container(argv, TOKEN)
            if failing == "drift": seen["HostConfig"]["Privileged"] = True
            return NS(returncode=0, stdout=json.dumps([seen]))
        return NS(returncode=0, stdout="cid\n")
    argv = t.capture(s, project, TOKEN, home)
    run = lambda: t.run_container(s, argv, TOKEN, podman)
    if failing: refuses(run, "container .HostConfig.Privileged" if failing == "drift" else "engine failed")
    else: assert run().returncode == 0
    assert calls[-1] == ("pod", "rm", "-f", "-i", "ab-" + TOKEN), (failing, calls)
    assert "--network=none" in calls[0] and "--userns=keep-id" in calls[0]
    assert sum(c[0] == "start" for c in calls) == (failing in (None, "start"))
    assert not [c for c in calls if c[0] in ("system", "image", "rmi", "volume", "pull", "secret")]
`)
})

test('the container program refuses an AI tool, login or key before it runs a control', () => {
  const program = python('print(t.PROGRAM, end="")'), dir = fs.mkdtempSync(join(tmpdir(), 'lima-program-'))
  const run = env => spawnSync(process.execPath, ['-e', program], { env: { PATH: dir, HOME: dir, ...env }, encoding: 'utf8' })
  try {
    // Outside the container /project is missing: a clean environment gets as far as the controls, then fails.
    const clean = run({})
    assert.match(clean.stdout, /^No AI tool, login or key in the container\n[\s\S]*Live controls exit /)
    assert.notEqual(clean.status, 0)
    const refused = result => { assert.equal(result.status, 1); assert.equal(result.stdout, ''); assert.match(result.stderr, /^AI tool, login or key/) }
    refused(run({ OPENAI_API_KEY: 'x' }))
    for (const name of ['claude', 'codex', '.claude', '.codex']) {
      fs.writeFileSync(join(dir, name), ''); refused(run({})); fs.rmSync(join(dir, name))
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
