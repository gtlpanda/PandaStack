"""Run the live fixture controls in the container that `autobuild --site-qa-browser` would create.

Run it by hand inside the Linux guest: python3 -I -B lima-fixture.py --project CLONE --commit SHA
The real supervisor builds the container arguments. Only the command after the image differs, and the
pod has no network. It proves the runner's container settings, not the launcher or a provider loop.
"""
import argparse
from contextlib import contextmanager
from importlib.util import module_from_spec, spec_from_file_location
import json
import os
from pathlib import Path
import re
import shutil
import subprocess as sp
import sys
import tempfile
from types import SimpleNamespace
import uuid

KIT = Path(__file__).resolve().parents[3]
IMAGE = "localhost/site-qa-browser:1"
MODULES = "graphs/site-qa/optional/site-qa/node_modules/"
# Runs in the container: refuse any AI tool, login or key, then run the live controls and judge their TAP.
PROGRAM = r"""
const { spawnSync } = require('node:child_process'), { existsSync } = require('node:fs'), { join } = require('node:path')
const env = process.env, tools = ['claude', 'codex'].flatMap(name => env.PATH.split(':').map(dir => join(dir, name)))
const homes = ['.claude', '.codex'].map(name => join(env.HOME, name))
const packages = ['@anthropic-ai', '@openai'].map(name => join('/usr/local/lib/node_modules', name))
const found = [...tools, ...homes, ...packages, '/run/autobuild-login'].filter(path => existsSync(path))
  .concat(Object.keys(env).filter(name => /API_?KEY|TOKEN|SECRET/i.test(name)))
if (found.length) { console.error('AI tool, login or key in the container: ' + found.join(', ')); process.exit(1) }
console.log('No AI tool, login or key in the container')
const dir = '/project/graphs/site-qa/tests/', options = { cwd: '/project', encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }
const run = spawnSync(process.execPath, ['--test', '--unhandled-rejections=strict', '--test-reporter=tap', dir + 'fixture-live.test.mjs'],
  { ...options, env: { ...env, SITE_QA_FIXTURE_LIVE: '1' } })
process.stdout.write(run.stdout ?? ''); process.stderr.write(run.stderr ?? '')
const judge = spawnSync(process.execPath, [dir + 'fixture-tap.mjs'], { ...options, input: run.stdout ?? '' })
process.stderr.write(judge.stderr ?? '')
console.log(`Live controls exit ${run.status}, TAP check exit ${judge.status}`)
process.exitCode = run.status === 0 && judge.status === 0 ? 0 : 1
"""


def require(ok, message):
    if not ok:
        raise ValueError(message)


@contextmanager
def private_env(home):
    # The runner mounts a login file and creates secrets from what it finds here, so it finds nothing.
    saved = dict(os.environ)
    try:
        os.environ.clear()
        os.environ.update(HOME=str(home), PATH=saved.get("PATH", ""))
        yield
    finally:
        os.environ.clear()
        os.environ.update(saved)


def load_supervisor(home):
    spec = spec_from_file_location("supervisor", KIT / "graphs/autobuild/tool/lib/supervisor.py")
    module = module_from_spec(spec)
    with private_env(home):
        spec.loader.exec_module(module)
    return module


def capture(s, project, token, home):
    """The one `podman create` argument list the real runner() builds. Nothing is executed."""
    require(not home.exists() or not any(home.iterdir()), "private home is not empty")
    calls = []

    def record(*args, **_):
        require(args[0] == "create" and not calls, f"unexpected engine call: {args[0]}")
        calls.append(list(args))
        return SimpleNamespace(stdout="captured")

    launch = {"AUTOBUILD_BACKEND": "codex", "AUTOBUILD_DELIVERY_MODE": "full"}
    # validate() needs a service. This one is never started.
    service = {"name": "unused", "image": "unused", "listen": 5432, "ready": ["true"]}
    data = dict(root=str(project), hunt=True, siteQaBrowser=True, launch=launch, limits={}, expectedBranch="",
                sandbox={"runnerImage": IMAGE}, services=[service])
    real, s.engine = s.engine, record
    try:
        with private_env(home):
            s.runner(data, s.validate(data), token)
    finally:
        s.engine = real
    require(len(calls) == 1, "the runner created no container")
    return calls[0]


def volumes(s, project, token):
    kit = [(str(KIT / item), f"/kit/{item}", False) for item in ("graphs", "core", "scripts", "agent-config.json")]
    return [(f"{s.STATE}/{token}.sock", "/run/autobuild.sock", False), (str(project), "/project", True), *kit]


def check_argv(argv, s, project, token):
    """Every option must be known. A changed runner fails here and needs a person to look."""
    socket, checkout, *kit = [["--volume", f"{src}:{dest}:{'rw' if rw else 'ro'}"] for src, dest, rw in volumes(s, project, token)]
    expected = ["create", *s.container(token, "runner"), "--user", f"{os.getuid()}:{os.getgid()}", *socket,
                "--workdir", "/project", *checkout, "--tmpfs", "/tmp:rw,exec", "--tmpfs", "/home/build:rw,mode=1777",
                "--env", "HOME=/home/build", "--env", "AUTOBUILD_BUGHUNT=1", "--env", f"AUTOBUILD_CLI={s.INNER}/cli.mjs",
                "--cap-drop=ALL", "--cap-add=SYS_CHROOT", "--security-opt=no-new-privileges", "--security-opt=unmask=/proc/*",
                *[word for volume in kit for word in volume], "--entrypoint", "node", IMAGE]
    require("--pull=never" in expected and argv[:len(expected)] == expected, "unexpected runner options")


def replace_command(argv):
    cut = argv.index(IMAGE) + 1
    added = ["-e", PROGRAM]
    return argv[:cut] + added, {"removed": argv[cut:], "added": added}


def expected_container(argv, token):
    """What `podman inspect` must report. Podman omits the /proc unmask, so only check_argv covers that."""
    mounts = [argv[i + 1].rsplit(":", 2) for i, word in enumerate(argv) if word == "--volume"]
    return {"State": {"Status": "created"}, "ImageName": IMAGE,
            "BoundingCaps": ["CAP_SYS_CHROOT"], "EffectiveCaps": ["CAP_SYS_CHROOT"],
            "HostConfig": {"Privileged": False, "SecurityOpt": ["no-new-privileges"], "PidMode": "private", "Devices": []},
            "Config": {"User": argv[argv.index("--user") + 1], "Labels": {"io.pandastack.autobuild": token},
                       "Entrypoint": ["node"], "Cmd": replace_command(argv)[0][argv.index(IMAGE) + 1:], "Secrets": None},
            "Mounts": [{"Type": "bind", "Source": src, "Destination": dest, "RW": mode == "rw"} for src, dest, mode in mounts]}


def check_container(actual, argv, token):
    def same(want, got, where):
        if isinstance(want, dict):
            require(isinstance(got, dict), f"container {where} is missing")
            for key, value in want.items():
                require(key in got, f"container {where}.{key} is missing")
                same(value, got[key], f"{where}.{key}")
        elif where == ".Mounts":
            require(isinstance(got, list) and len(got) == len(want), "container mounts differ")
            for one, two in zip(*[sorted(rows, key=lambda row: row["Destination"]) for rows in (want, got)]):
                same(one, two, "mount")
        else:
            require(want == got, f"container {where} is {got}, not {want}")
    same(expected_container(argv, token), actual, "")


def podman(*args):
    live = args[0] == "start"
    result = sp.run(["podman", *args], stdout=None if live else sp.PIPE, text=True, timeout=1200 if live else 120)
    require(live or result.returncode == 0, f"podman {args[0]} failed (exit {result.returncode})")
    return result


def run_container(s, argv, token, engine=podman):
    pod = "ab-" + token
    try:
        engine("pod", "create", "--name", pod, "--label", f"{s.LABEL}={token}", "--share=net", "--userns=keep-id",
               "--network=none", "--cpus", "1", "--memory", "2g")
        cid = engine(*replace_command(argv)[0]).stdout.strip()
        check_container(json.loads(engine("inspect", cid).stdout)[0], argv, token)
        return engine("start", "-a", cid)
    finally:
        engine("pod", "rm", "-f", "-i", pod)


def check_checkout(path, commit):
    def git(*args):
        # An inherited GIT_DIR would make git answer for another repository.
        env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
        return sp.run(["git", "-C", str(path), *args], env=env, capture_output=True, text=True, check=True, timeout=60).stdout
    require(git("rev-parse", "HEAD").strip() == commit, f"{path} is not at {commit}")
    dirty = [line for line in git("status", "--porcelain").splitlines() if line != "?? " + MODULES]
    require(not dirty, f"{path} has local changes")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--project", required=True, type=Path, help="a separate clone with Playwright installed")
    parser.add_argument("--commit", required=True, help="the full reviewed commit")
    args = parser.parse_args()
    require(sys.platform == "linux" and os.getuid() > 0, "run this as a non-root user inside the Linux guest")
    require(re.fullmatch("[0-9a-f]{40}", args.commit), "--commit must be a full commit id")
    project, token = args.project.resolve(), uuid.uuid4().hex
    for path in (KIT, project):
        check_checkout(path, args.commit)
    home = Path(tempfile.mkdtemp(prefix="lima-fixture-"))
    try:
        s = load_supervisor(home)
        argv = capture(s, project, token, home)
        check_argv(argv, s, project, token)
        s.STATE.mkdir(parents=True)
        (s.STATE / (token + ".sock")).touch()  # Nothing listens: the controls never call the supervisor.
        image = podman("image", "inspect", "--format", "{{.Id}}", IMAGE).stdout.strip()
        print(json.dumps({"commit": args.commit, "image": image, "argv": argv, "command": replace_command(argv)[1]}), flush=True)
        code = run_container(s, argv, token).returncode
    finally:
        shutil.rmtree(home)
    print(f"LIMA-FIXTURE: {'PASS' if code == 0 else 'FAIL'} (container exit {code}, pod removed)")
    return 0 if code == 0 else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ValueError, KeyError, OSError, sp.SubprocessError) as error:
        print("LIMA-FIXTURE: FAIL", error, file=sys.stderr)
        sys.exit(1)
