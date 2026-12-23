"""Rootless Linux supervisor. The registry and engine stay outside the runner."""
import hashlib
import fcntl
import json
import os
from pathlib import Path
import re
import select
import shutil
import signal
import socket
import sqlite3
import subprocess as sp
import sys
import time
import uuid

STATE = Path.home() / ".local/state/pandastack/autobuild"
KIT = Path(__file__).resolve().parents[4]
LABEL = "io.pandastack.autobuild"
INNER = "/kit/graphs/autobuild/tool/lib"
stopping = False


def interrupt(*_):
    global stopping
    stopping = True


def require(ok, message):
    if not ok:
        raise ValueError(message)


def identity(pid):
    try:
        fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
        if fields[0] != "Z":
            return Path("/proc/sys/kernel/random/boot_id").read_text().strip() + ":" + fields[19]
    except (FileNotFoundError, ProcessLookupError):
        pass
    return None


def engine(*args, check=True, env=None, timeout=60):
    # Never echo service arguments, environment or engine stderr into a loop log.
    result = sp.run(["podman", *args], capture_output=True, text=True, env=env, timeout=timeout)
    if check:
        require(result.returncode == 0, f"podman {args[0]} failed (exit {result.returncode})")
    return result


def cleanup(db, row):
    token = row["id"]
    require(re.fullmatch("[a-f0-9]{32}", token), "invalid registry ID")
    target = row["pod"] or "ab-" + token
    present = engine("pod", "exists", target, check=False).returncode
    if present == 0:
        pod = json.loads(engine("pod", "inspect", target).stdout)
        if isinstance(pod, list):
            pod = pod[0]
        require(pod["Labels"].get(LABEL) == token and pod["Name"] == "ab-" + token,
                "pod ownership mismatch, refusing cleanup")
        for item in pod.get("Containers") or []:
            if item["Id"] != pod["InfraContainerID"]:
                labels = json.loads(engine("inspect", "--format", "{{json .Config.Labels}}", item["Id"]).stdout)
                require(labels.get(LABEL) == token, "foreign member, refusing cleanup")
        engine("pod", "rm", "-f", pod["Id"])
    else:
        require(present == 1, "unable to check pod ownership")
    for sid in engine("secret", "ls", "--filter", "name=ab-" + token + "-", "-q").stdout.split():
        secret = json.loads(engine("secret", "inspect", sid).stdout)[0]
        if secret["Spec"]["Name"].startswith("ab-" + token + "-") and secret["Spec"].get("Labels", {}).get(LABEL) == token:
            engine("secret", "rm", secret["ID"])
    channel = STATE / (token + ".sock")
    if channel.is_socket():
        channel.unlink()
    with db:
        db.execute("DELETE FROM reservations WHERE id=?", (token,))
        db.execute("DELETE FROM diagnostics WHERE id=?", (token,))
        db.execute("DELETE FROM histories WHERE id=?", (token,))
        db.execute("DELETE FROM paths WHERE id=?", (token,))
        db.execute("DELETE FROM warnings WHERE id=?", (token,))
        db.execute("DELETE FROM members WHERE id=?", (token,))
        db.execute("UPDATE budgets SET leader=NULL WHERE leader=?", (token,))
        db.execute("DELETE FROM budgets WHERE kind='refused' AND account NOT IN (SELECT account FROM members)")
        db.execute("DELETE FROM loops WHERE id=?", (token,))
        db.execute("DELETE FROM runs WHERE id=?", (token,))


def reap(db):
    with (STATE / "reap.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        for row in db.execute("SELECT * FROM runs").fetchall():
            if identity(row["supervisor"]) != row["birth"]:
                cleanup(db, row)


def site_qa_eligible(data):
    return data.get("hunt") is True and data["launch"].get("AUTOBUILD_DELIVERY_MODE") == "full"


def validate(data):
    root = Path(data["root"]).resolve()
    require((root / ".git").is_dir() and not (root / ".git").is_symlink()
            and not (root / ".git/worktrees").exists() and not (root / ".git/objects/info/alternates").exists(), "use a dedicated independent clone for each sandbox")
    require(not STATE.is_relative_to(root) and not KIT.is_relative_to(root) and ":" not in str(root),
            "sandbox checkout must be separate from the supervisor and kit")
    browser = data.get("siteQaBrowser", False)
    require(type(browser) is bool and not (browser and data.get("doctor")), "invalid site QA browser request")
    require(not browser or site_qa_eligible(data), "--site-qa-browser needs hunts enabled and delivery mode full")
    opts = data["sandbox"]
    require(isinstance(opts, dict) and not (opts.keys() - {"runnerImage", "cpus", "memory", "diskGiB", "checks"}), "invalid sandbox settings")
    image = r"[a-zA-Z0-9][a-zA-Z0-9./_:@-]*"
    require(re.fullmatch(image, opts.get("runnerImage", "localhost/autobuild-node24:1")), "invalid runner image")
    require(type(opts.get("cpus", 1)) is int and opts.get("cpus", 1) > 0, "invalid CPU count")
    size = r"[1-9][0-9]*[mg]"
    require(re.fullmatch(size, opts.get("memory", "2g")), "invalid memory size")
    require(type(opts.get("diskGiB", 2)) is int and 0 < opts.get("diskGiB", 2) < 2**30, "invalid diskGiB")
    checks = opts.get("checks", {})
    require(isinstance(checks, dict) and not (checks.keys() - {"browser", "dependencies"}), "invalid diagnostic checks")
    for argv in checks.values():
        require(isinstance(argv, list) and argv and all(isinstance(a, str) for a in argv), "expected check argv")
    ports, names = set(), {"runner"}
    require(isinstance(data["services"], list) and data["services"], "missing services")
    for s in data["services"]:
        require(not (s.keys() - {"name", "image", "env", "args", "listen", "shmSize", "ready",
                                 "readyTimeoutSeconds", "secrets"}), "unknown service field")
        require(re.fullmatch("[a-z][a-z0-9-]*", s["name"]) and s["name"] not in names, "invalid or duplicate service")
        names.add(s["name"])
        require(re.fullmatch(image, s["image"]), "invalid image")
        port = s["listen"]
        require(type(port) is int and 0 < port < 65536 and port not in ports, "invalid or duplicate port")
        ports.add(port)
        require(re.fullmatch(size, s.get("shmSize", "64m")), "invalid shmSize")
        for values in (s.get("args", []), s["ready"]):
            require(isinstance(values, list) and all(isinstance(v, str) and "\0" not in v for v in values), "expected argv")
        require(s["ready"] and not s["ready"][0].startswith("-"), "invalid readiness command")
        require(type(s.get("readyTimeoutSeconds", 60)) is int and 0 < s.get("readyTimeoutSeconds", 60) <= 3600, "invalid timeout")
        for key, value in s.get("env", {}).items():
            require(re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key) and isinstance(value, str), "invalid environment")
        for name, key in s.get("secrets", {}).items():
            require(re.fullmatch(r"[A-Za-z0-9_-]+", name) and key in os.environ, "missing service secret")
    return root


def container(token, name):
    return ["--pod", "ab-" + token, "--name", f"ab-{token}-{name}", "--label", LABEL + "=" + token,
            "--pull=never", "--image-volume=ignore", "--log-driver=none"]


def start_service(token, s, alive):
    # Podman 5.4 silently inherits pod shm size even with --share=net
    # and a per-container --shm-size. Mount each service's own tmpfs.
    shm = "/dev/shm:rw,nosuid,nodev,noexec,mode=1777,size=" + s.get("shmSize", "64m")
    args = ["run", "-d", "--user", "0", *container(token, s["name"]), "--tmpfs", shm]
    for key, value in s.get("env", {}).items():
        args.extend(["--env", key + "=" + value])
    for name, key in s.get("secrets", {}).items():
        # Engine-managed ephemeral secret. Name and owner recorded before creation.
        secret = f'ab-{token}-{s["name"]}-{name}'
        engine("secret", "create", "--label", LABEL + "=" + token, "--env", secret, key)
        args.extend(["--secret", secret + ",target=" + name])
    cid = engine(*args, s["image"], *s.get("args", [])).stdout.strip()
    end = time.monotonic() + s.get("readyTimeoutSeconds", 60)
    while alive() and time.monotonic() < end:
        try:
            ready = engine("exec", cid, *s["ready"], check=False, timeout=min(10, max(1, end-time.monotonic())))
            if ready.returncode == 0:
                return cid
        except sp.TimeoutExpired:
            # The first rootless exec can be slow on cold storage.
            continue
        require(engine("inspect", "--format", "{{.State.Running}}", cid).stdout.strip() == "true", "service exited: " + s["name"])
        time.sleep(.4)
    raise ValueError("service did not become ready: " + s["name"])


def runner(data, root, token):
    opts = data["sandbox"]
    launch = data["launch"]
    uid = str(os.getuid())
    access = "ro" if data.get("doctor") else "rw"
    args = ["create", *container(token, "runner"), "--user", uid + ":" + str(os.getgid()),
            "--volume", f"{STATE}/{token}.sock:/run/autobuild.sock:ro",
            "--workdir", "/project", "--volume", f"{root}:/project:{access}",
            "--tmpfs", "/tmp:rw,exec", "--tmpfs", "/home/build:rw,mode=1777",
            "--env", "HOME=/home/build", "--env", "AUTOBUILD_BUGHUNT=" + str(int(data["hunt"])),
            "--env", "AUTOBUILD_CLI=" + INNER + "/cli.mjs"]
    # No host PID namespace, privileged mode or seccomp bypass. No extra
    # capability except SYS_CHROOT for an explicit --site-qa-browser run.
    args.append("--cap-drop=ALL")
    if data.get("siteQaBrowser") is True and not data.get("doctor") and site_qa_eligible(data):
        args.append("--cap-add=SYS_CHROOT")
    args.append("--security-opt=no-new-privileges")
    # Nested unshare --mount-proc needs a complete proc mount.
    if data["hunt"] and launch["AUTOBUILD_DELIVERY_MODE"] != "pr-first":
        args.append("--security-opt=unmask=/proc/*")
    for item in ("graphs", "core", "scripts", "agent-config.json"):
        args.extend(["--volume", f"{KIT / item}:/kit/{item}:ro"])
    codex = launch["AUTOBUILD_BACKEND"] == "codex"
    auth = Path(os.getenv("CODEX_HOME" if codex else "CLAUDE_CONFIG_DIR",
                          Path.home() / (".codex" if codex else ".claude")))
    credential = "auth.json" if codex else ".credentials.json"
    if (auth / credential).is_file():
        args.extend(["--volume", f"{auth / credential}:/run/autobuild-login:ro"])
    for key in (["OPENAI_API_KEY", "CODEX_API_KEY"] if codex else ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"]):
        if key in os.environ:
            secret = f"ab-{token}-provider-{key}"
            engine("secret", "create", "--label", LABEL + "=" + token, "--env", secret, key)
            args.extend(["--secret", secret + ",type=env,target=" + key])
    args.extend(["--entrypoint", "node", opts.get("runnerImage", "localhost/autobuild-node24:1"),
                 INNER + "/runner.mjs", json.dumps(launch), json.dumps(data["limits"]),
                 data["expectedBranch"] or "", "doctor" if data.get("doctor") else "run"])
    return engine(*args).stdout.strip()


def is_wsl():
    return "microsoft" in os.uname().release.lower()


def disk_check(root, store, required):
    # A WSL filesystem's virtual capacity is independent of free space
    # on the Windows volume that backs its VHDX.
    for directory in {root, store}:
        require(shutil.disk_usage(directory).free >= required,
                f"insufficient Linux storage, need {required // 2**30} GiB including reservations")
    if is_wsl():
        try:
            result = sp.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
                             "[System.IO.DriveInfo]::new('C:').AvailableFreeSpace"],
                            capture_output=True, text=True, timeout=10, check=True)
            windows = int(result.stdout.strip())
        except (ValueError, OSError, sp.SubprocessError):
            raise ValueError("cannot verify Windows C: free space, check WSL interop and powershell.exe")
        require(windows >= required, f"insufficient Windows C: space, need {required // 2**30} GiB including reservations")


def check_database(cid, service):
    # pg_isready identifies a Postgres service without relying on image tags.
    if Path(service["ready"][0]).name != "pg_isready":
        return
    env = service.get("env", {})
    user = env.get("POSTGRES_USER", "postgres")
    dbname = env.get("POSTGRES_DB", user)
    size = service.get("shmSize", "64m")
    expected = int(size[:-1]) * (2**30 if size.endswith("g") else 2**20)
    actual = int(engine("exec", cid, "df", "-B1", "--output=size", "/dev/shm").stdout.split()[-1])
    require(actual >= expected, "PostgreSQL /dev/shm smaller than configured")
    values = engine("exec", cid, "psql", "-XqAt", "-U", user, "-d", dbname, "-p", str(service["listen"]),
                    "-c", "SHOW max_connections; SHOW max_locks_per_transaction;").stdout.splitlines()
    require(len(values) == 2, "PostgreSQL settings unavailable")
    for key, value in zip(("max_connections", "max_locks_per_transaction"), values):
        for option in service.get("args", []):
            if option.startswith(key + "="):
                require(option.split("=", 1)[1] == value, "PostgreSQL setting mismatch: " + key)
    print(f"PASS PostgreSQL {service['listen']} shm={actual} max_connections={values[0]} max_locks_per_transaction={values[1]}", flush=True)


def capacity():
    cpus = len(os.sched_getaffinity(0))
    mem = os.sysconf("SC_PHYS_PAGES") * os.sysconf("SC_PAGE_SIZE") // 2**20
    for line in Path("/proc/self/cgroup").read_text().splitlines():
        if line.startswith("0::"):
            group = Path("/sys/fs/cgroup") / line[3:].lstrip("/")
            for p in (group, *group.parents):
                if not p.is_relative_to("/sys/fs/cgroup"):
                    break
                if (p / "cpu.max").exists():
                    quota, period = (p / "cpu.max").read_text().split()
                    if quota != "max":
                        cpus = min(cpus, max(1, int(quota) // int(period)))
                if (p / "memory.max").exists():
                    limit = (p / "memory.max").read_text().strip()
                    if limit != "max":
                        mem = min(mem, int(limit) // 2**20)
    settings = STATE / "capacity.json"
    maximum = json.loads(settings.read_text())["maxLoops"] if settings.exists() else cpus
    require(type(maximum) is int and maximum > 0, "invalid maxLoops")
    return maximum, cpus, mem


def admit(db, token, data, alive):
    opts = data["sandbox"]
    cpu = opts.get("cpus", 1)
    size = opts.get("memory", "2g")
    memory = int(size[:-1]) * (1024 if size.endswith("g") else 1)
    disk = opts.get("diskGiB", 2)
    store = Path(engine("info", "--format", "{{.Store.GraphRoot}}").stdout.strip())
    announced = False
    while alive():
        maximum, cpus, mem = capacity()
        require(cpu <= cpus and memory <= mem, "request exceeds machine capacity")
        with db:
            db.execute("BEGIN IMMEDIATE")
            first = db.execute("SELECT id FROM loops WHERE status='queued' ORDER BY rowid LIMIT 1").fetchone()
            active, used, reserved = db.execute(
                "SELECT COUNT(*),TOTAL(cpu),TOTAL(memory) FROM loops WHERE status='running'").fetchone()
            if first and first[0] == token and active < maximum and used + cpu <= cpus and reserved + memory <= mem:
                held = db.execute("SELECT COALESCE(SUM(gib),0) FROM reservations").fetchone()[0]
                disk_check(data["root"], store, (held + disk + 2) * 2**30)
                db.execute("INSERT INTO reservations VALUES(?,?)", (token, disk))
                if data.get("doctor"):
                    print("PASS admission CPU, memory, disk and Windows C:" if is_wsl() else "PASS admission CPU, memory and Linux disk", flush=True)
                db.execute("UPDATE loops SET status='running',cpu=?,memory=? WHERE id=?", (cpu, memory, token))
                return 0
        # Two probes start together. Let the same pair's first transaction
        # settle before deciding the second cannot fit.
        if data.get("doctor") and first and first[0] != token and db.execute(
                "SELECT 1 FROM diagnostics WHERE id=? AND pair=?", (first[0], data["doctor"])).fetchone():
            time.sleep(.1)
            reap(db)
            continue
        if not data["wait"]:
            print("autobuild capacity unavailable (--no-wait)", file=sys.stderr)
            return 17
        if not announced:
            print("Queued", token, flush=True)
            announced = True
        time.sleep(.4)
        reap(db)
    return 130


def registry(db, action, request):
    if action == "stop":
        with db:
            result = db.execute("UPDATE loops SET stop=1 WHERE id=?", (request["id"],))
            require(result.rowcount == 1, "No such active run")
        print("Stop requested for", request["id"])
        return 0
    rows = request["rows"] + [dict(r) for r in db.execute(
        "SELECT id,root,branch,pid,started,feature,status,kind AS waiting FROM runs JOIN loops USING(id) LEFT JOIN members USING(id) LEFT JOIN budgets USING(account) ORDER BY started")]
    for r in rows:
        r["overlaps"] = warnings(db, r["id"])
    if request["json"]:
        print(json.dumps(rows))
    elif not rows:
        print("No running loops.")
    else:
        for r in rows:
            print(r["id"], r.get("waiting") or r["status"], r["root"], r["branch"], r["feature"] or "-", r["pid"],
                  time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(r["started"] / 1000)))
            for warning in r["overlaps"]:
                print("  FROZEN" if warning["protectedPath"] else "  SHARED", json.dumps(warning["file"]), warning["peer"])
    return 0


def budget(db, token, payload):
    action = payload["action"]
    now = int(time.time() * 1000)
    with db:
        db.execute("BEGIN IMMEDIATE")
        account = db.execute("SELECT account FROM members WHERE id=?", (token,)).fetchone()[0]
        row = db.execute("SELECT * FROM budgets WHERE account=?", (account,)).fetchone()
        leader = row and row["leader"] == token
        if action in ("clear", "release", "refused"):
            require(leader, "not probe owner")
            if action == "clear":
                db.execute("DELETE FROM budgets WHERE account=?", (account,))
                return {}
            if action == "refused":
                db.execute("UPDATE budgets SET kind='refused',leader=NULL WHERE account=?", (account,))
                return {"kind": "refused"}
            db.execute("UPDATE budgets SET leader=NULL WHERE account=?", (account,))
            return {}
        if row and row["kind"] == "refused":
            return {"kind": "refused"}
        if action == "pause":
            kind, until, known = payload["kind"], payload["until"], payload["known"]
            require(kind in ("auth", "usage_limit") and type(until) is int and type(known) is bool
                    and 0 < until < 2**63, "invalid pause")
            if not row or leader or (not row["leader"] and (
                    (kind == "auth" and row["kind"] != kind) or
                    (known and kind == row["kind"] and (not row["known"] or until > row["until"])))):
                if (not row or kind != row["kind"]) and not db.execute("SELECT 1 FROM diagnostics WHERE id=?", (token,)).fetchone():
                    ids = [r[0] for r in db.execute("SELECT id FROM members WHERE account=?", (account,))]
                    print("Login required" if kind == "auth" else "Usage limit", "waiting:", *ids, flush=True)
                db.execute("REPLACE INTO budgets VALUES(?,?,?,?,NULL)", (account, kind, until, known))
                row = db.execute("SELECT * FROM budgets WHERE account=?", (account,)).fetchone()
        if not row:
            return {}
        if row["until"] <= now and row["known"]:
            db.execute("DELETE FROM budgets WHERE account=?", (account,))
            return {}
        claim = row["until"] <= now and not row["leader"]
        if claim:
            db.execute("UPDATE diagnostics SET probes=probes+1 WHERE id=?", (token,))
            db.execute("UPDATE budgets SET leader=? WHERE account=?", (token, account))
        return {"kind": row["kind"], "until": max(now + 500, row["until"]), "probe": claim}


def overlaps(db, token, payload):
    with db:
        db.execute("BEGIN IMMEDIATE")
        if "history" in payload:
            history = payload["history"]
            require(isinstance(history, list) and len(history) <= 8192 and all(
                isinstance(h, str) and re.fullmatch("[0-9a-f]{40,64}", h) for h in history), "invalid history")
            db.execute("REPLACE INTO histories VALUES(?,?)", (token, json.dumps(history)))
            bases = []
            for peer, commits in db.execute("SELECT * FROM histories WHERE id!=?", (token,)):
                other = set(json.loads(commits))
                base = next((h for h in history if h in other), None)
                if base:
                    bases.append(base)
            return {"id": token, "bases": bases}
        db.execute("DELETE FROM paths WHERE id=?", (token,))
        for base, files in payload["changes"].items():
            require(isinstance(files, dict) and re.fullmatch("[0-9a-f]{40,64}", base), "invalid paths")
            db.executemany("INSERT INTO paths VALUES(?,?,?,?)",
                           ((token, base, name, flag) for name, flag in files.items() if type(flag) is bool))
        pairs = db.execute("""SELECT a.id,b.id,a.name,a.frozen OR b.frozen
            FROM paths a JOIN paths b USING(base,name)
            WHERE a.id=? AND b.id!=a.id""", (token,)).fetchall()
        for a, b, name, flag in pairs:
            db.executemany("REPLACE INTO warnings VALUES(?,?,?,?)", [(a,b,name,flag), (b,a,name,flag)])
        return {"warnings": warnings(db, token)}


def warnings(db, token):
    return [{"peer": peer, "file": file, "protectedPath": bool(flag)}
            for peer, file, flag in db.execute("SELECT peer,name,frozen FROM warnings WHERE id=? ORDER BY name", (token,))]


def message(db, token, payload):
    if "barrier" in payload:
        stage = payload["barrier"]
        require(stage in (1, 2), "invalid diagnostic stage")
        with db:
            db.execute("UPDATE diagnostics SET stage=MAX(stage,?) WHERE id=?", (stage, token))
            row = db.execute("""SELECT COUNT(*) AS peers, SUM(probes) AS probes FROM diagnostics
                WHERE pair=(SELECT pair FROM diagnostics WHERE id=?) AND stage>=?""", (token, stage)).fetchone()
            if stage == 1 and row["peers"] == 2 and not row["probes"]:
                db.execute("""INSERT OR IGNORE INTO budgets SELECT account,'auth',0,0,NULL
                           FROM members WHERE id=?""", (token,))
            return dict(row)
    if "history" in payload or "changes" in payload:
        return overlaps(db, token, payload)
    if "action" in payload:
        return budget(db, token, payload)
    feature = payload["feature"]
    require(feature is None or isinstance(feature, str) and len(feature) < 1024, "invalid feature")
    with db:
        db.execute("UPDATE loops SET feature=? WHERE id=?", (feature, token))
    return {}


def handle(server, db, token):
    if not select.select([server], [], [], .2)[0]:
        return
    client, _ = server.accept()
    with client:
        client.settimeout(1)
        try:
            payload = json.loads(client.makefile("rb").readline(4 * 1024 * 1024))
            client.sendall(json.dumps(message(db, token, payload)).encode())
        except (ValueError, KeyError, TypeError, OSError, AttributeError, sqlite3.Error):
            pass


def run(db, data, owner):
    root = validate(data)
    require(os.getuid() and engine("info", "--format", "{{.Host.Security.Rootless}}").stdout.strip() == "true",
            "rootless Podman required")
    if data.get("doctor"):
        controllers = engine("info", "--format", "{{.Host.CgroupControllers}}").stdout.strip("[] \n").split()
        require({"cpu", "memory"}.issubset(controllers), "missing cgroup CPU or memory delegation")
        print("PASS CPU and memory controllers", flush=True)
    token = uuid.uuid4().hex
    parent = identity(owner)

    def alive():
        return not stopping and parent and identity(owner) == parent and os.getppid() == owner and not db.execute("SELECT stop FROM loops WHERE id=?", (token,)).fetchone()[0]
    with db:
        try:
            db.execute("BEGIN IMMEDIATE")
            account = data["launch"]["AUTOBUILD_BACKEND"] + ":" + os.getenv("AUTOBUILD_ACCOUNT_ID", "default")
            if data.get("doctor"):
                account = "diagnostic:" + data["doctor"]
                db.execute("INSERT INTO diagnostics VALUES(?,?,0,0)", (token, data["doctor"]))
            db.execute("INSERT INTO members VALUES(?,?)", (token, hashlib.sha256(account.encode()).hexdigest()))
            for (other,) in db.execute("SELECT root FROM runs"):
                if root.is_relative_to(other) or Path(other).is_relative_to(root):
                    db.rollback()
                    return 11
            db.execute("INSERT INTO runs(id,root,supervisor,birth) VALUES (?,?,?,?)",
                       (token, str(root), os.getpid(), identity(os.getpid())))
            db.execute("INSERT INTO loops(id,branch,pid,started,status) VALUES(?,?,?,?,?)",
                       (token, data["branch"], owner, int(time.time() * 1000), "queued"))
        except sqlite3.IntegrityError:
            db.rollback()
            return 11
    server = socket.socket(socket.AF_UNIX)
    try:
        code = admit(db, token, data, alive)
        if code:
            return code
        server.bind(str(STATE / (token + ".sock")))
        server.listen()
        if data.get("doctor"):
            print("PASS independent clone and rootless Podman", flush=True)
        opts = data["sandbox"]
        pod = engine("pod", "create", "--name", "ab-" + token, "--label", LABEL + "=" + token,
                     "--share=net", "--userns=keep-id", "--network=slirp4netns:allow_host_loopback=false",
                     "--cpus", str(opts.get("cpus", 1)), "--memory", opts.get("memory", "2g")).stdout.strip()
        with db:
            db.execute("UPDATE runs SET pod=? WHERE id=?", (pod, token))
        for service in data["services"]:
            if not alive():
                return 130
            service_id = start_service(token, service, alive)
            if data.get("doctor"):
                check_database(service_id, service)
        if not alive():
            return 130
        cid = runner(data, root, token)
        with sp.Popen(["podman", "start", "-a", cid]) as child:
            while child.poll() is None:
                if not alive():
                    engine("stop", "-t", "10", cid, check=False)
                    return 130
                handle(server, db, token)
            return child.returncode if child.returncode >= 0 else 130
    finally:
        server.close()
        cleanup(db, db.execute("SELECT * FROM runs WHERE id=?", (token,)).fetchone())


def main():
    os.umask(0o077)
    signal.signal(signal.SIGTERM, interrupt)
    signal.signal(signal.SIGINT, interrupt)
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    db = sqlite3.connect(STATE / "runs.db", timeout=15)
    db.row_factory = sqlite3.Row
    db.execute("CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, root TEXT UNIQUE, supervisor INTEGER, birth TEXT, pod TEXT)")
    db.execute("""CREATE TABLE IF NOT EXISTS loops(id TEXT PRIMARY KEY,branch TEXT,pid INTEGER,started INTEGER,
                status TEXT,feature TEXT,cpu INTEGER,memory INTEGER,stop INTEGER DEFAULT 0)""")
    db.execute("CREATE TABLE IF NOT EXISTS members(id TEXT PRIMARY KEY,account TEXT)")
    db.execute("CREATE TABLE IF NOT EXISTS budgets(account TEXT PRIMARY KEY,kind TEXT,until INTEGER,known INTEGER,leader TEXT)")
    db.execute("CREATE TABLE IF NOT EXISTS histories(id TEXT PRIMARY KEY,history TEXT)")
    db.execute("CREATE TABLE IF NOT EXISTS paths(id TEXT,base TEXT,name TEXT,frozen INTEGER,PRIMARY KEY(id,base,name))")
    db.execute("CREATE TABLE IF NOT EXISTS warnings(id TEXT,peer TEXT,name TEXT,frozen INTEGER,PRIMARY KEY(id,peer,name))")
    db.execute("CREATE TABLE IF NOT EXISTS reservations(id TEXT PRIMARY KEY,gib INTEGER)")
    db.execute("CREATE TABLE IF NOT EXISTS diagnostics(id TEXT PRIMARY KEY,pair TEXT,stage INTEGER,probes INTEGER)")
    reap(db)
    if sys.argv[1] in ("status", "stop"):
        return registry(db, sys.argv[1], json.load(sys.stdin))
    if sys.argv[1] == "run":
        return run(db, json.load(sys.stdin), int(sys.argv[2]))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ValueError, KeyError, TypeError, AttributeError, OSError, sqlite3.Error, sp.TimeoutExpired) as error:
        print("FAIL autobuild supervisor:", error if type(error) is ValueError else type(error).__name__, file=sys.stderr)
        sys.exit(5)
