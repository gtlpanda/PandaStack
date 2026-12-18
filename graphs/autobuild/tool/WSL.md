# Operating concurrent autobuild loops on Linux and WSL2

Run these steps inside the Linux distribution, with projects on its native
filesystem. On macOS, runs are host runs: `autobuild run` starts a
configuration's `services` with Podman or Docker on 127.0.0.1 (README,
"Concurrent sandbox runs"), and a sandbox doctor exits 5 there. Keep a single
host loop when resources are shared. The registry is local to one OS user and
machine.

## Install and size the machine

The example below targets a Debian or Ubuntu WSL2 distribution with systemd,
Node 24, Git and an existing PandaStack checkout. Docker alone does not
provide the rootless Podman implementation. Before installing, check both
Linux and Windows space. Image builds happen before admission control.

```bash
set -euo pipefail
df -h "$HOME"
powershell.exe -NoProfile -NonInteractive -Command '[System.IO.DriveInfo]::new("C:").AvailableFreeSpace / 1GB'
sudo apt-get update
sudo apt-get install -y podman passt slirp4netns uidmap dbus-user-session python3 rsync
grep "^$(id -un):" /etc/subuid /etc/subgid
systemctl --user is-active dbus.socket
podman info --format '{{.Host.Security.Rootless}} {{.Host.CgroupVersion}} {{.Host.CgroupManager}} {{.Host.CgroupControllers}}'
node --version
cd "$HOME/PandaStack"   # substitute the actual kit directory
git switch main
git pull --ff-only
./install.sh
kit="$PWD/graphs/autobuild/tool"
cd "$kit"
podman pull docker.io/pgvector/pgvector:pg17
podman build -t localhost/autobuild-node24:1 -f integration/Containerfile integration
podman build -t localhost/autobuild-browser:1 -f integration/Containerfile.browser integration
```

Expect subordinate UID and GID ranges, an active user bus and rootless
cgroup v2 with CPU and memory delegation. If systemd is disabled, enable
`systemd=true` under `[boot]` in /etc/wsl.conf, finish or stop all loops
and other WSL work, then restart WSL from Windows. Never shut down WSL
under a running build. Verify the clock again after restarting.

For a 32-core machine with 30 GiB RAM and about 24 GiB available, start
with two slots, 4 CPUs, 8g memory and 8 GiB of disk per sandbox. Reassess
peak memory and disk during a full gate. The admission limit covers
registered sandboxes only. A host build or other programs still use memory.
Create the following file, or edit an existing one without overwriting it.

```bash
state="$HOME/.local/state/pandastack/autobuild"
mkdir -p -m 700 "$state"
( set -C; echo '{"maxLoops":2}' > "$state/capacity.json" )
```

Before creating a pod the supervisor checks the checkout volume, Podman
graph storage and on WSL the Windows C drive via PowerShell. It requires
free space for all diskGiB reservations plus 2 GiB headroom on each.
The per-loop default is 2 GiB. This is a free-space check, not a quota.
Keep monitoring both volumes. Include any other VHDX backing drive in
manual checks. Removing pods frees Linux storage but may leave the Windows
virtual disk expanded. Images remain cached. The supervisor never prunes
other workloads.

## Prepare two independent clones

Stop the source loop gracefully first. For older installations without a
registry use the original terminal's interrupt. Confirm the process and its
gate have exited. Preserve the original checkout and all ignored files.
The following Bash function takes an existing checkout, including a linked
worktree, and a **new** destination. Use it separately for each build branch.
It copies the current branch history, staged and unstaged tracked changes,
nonignored untracked files, and the configured state and log directories.
It refuses conflicts, detached heads and nested state paths outside the clone.
It assumes ordinary files and directories, no submodules or sparse checkout.

```bash
copy_build() (
  set -euo pipefail
  umask 077
  src=$(realpath "$1")
  dst=$2
  test ! -e "$dst" && test ! -L "$dst" || exit 1
  branch=$(git -C "$src" symbolic-ref --short HEAD)
  test -z "$(git -C "$src" ls-files -u)"
  git clone --no-local --branch "$branch" "$src" "$dst"
  test "$(git -C "$src" rev-parse HEAD)" = "$(git -C "$dst" rev-parse HEAD)"
  if ! git -C "$src" diff --cached --quiet; then
    git -C "$src" diff --cached --binary --full-index | git -C "$dst" apply --index
  fi
  if ! git -C "$src" diff --quiet; then
    git -C "$src" diff --binary --full-index | git -C "$dst" apply
  fi
  git -C "$src" ls-files -z --others --exclude-standard |
    rsync -a --from0 --files-from=- --exclude=node_modules "$src/" "$dst/"
  for key in stateDir logsDir; do
    d=$(cd "$src" && node -p "require('./autobuild.json').$key || ('$key' === 'stateDir' ? '.harness' : 'logs')")
    case "$d" in /*|.|..|../*|*/../*|*/..|.git|.git/*) exit 1;; esac
    test -d "$src/$d" || continue
    test "$(realpath "$src/$d")" = "$src/$d"
    test "$(realpath -m "$dst/$d")" = "$(realpath "$dst")/$d"
    mkdir -p "$dst/$d"
    rsync -a --exclude=/loop.pid "$src/$d/" "$dst/$d/"
  done
  # Untracked dependency symlinks may appear in status despite node_modules/ ignores.
  compare=(status --porcelain=v1 -uall -- . ':(exclude,glob)**/node_modules' ':(exclude,glob)**/node_modules/**')
  diff <(git -C "$src" "${compare[@]}") <(git -C "$dst" "${compare[@]}")
  diff <(git -C "$src" diff --cached --binary) <(git -C "$dst" diff --cached --binary)
  diff <(git -C "$src" diff --binary) <(git -C "$dst" diff --binary)
  git -C "$dst" branch --unset-upstream
  git -C "$dst" remote rename origin source
  git -C "$dst" remote set-url --push source DISABLED
  if url=$(git -C "$src" remote get-url origin 2>/dev/null); then
    git -C "$dst" remote add origin "$url"
    git -C "$dst" fetch origin
  fi
)
copy_build "$HOME/work/branch-one" "$HOME/loop-one"
copy_build "$HOME/work/branch-two" "$HOME/loop-two"
```

Review any failure before continuing. The destination is disposable until
verified. Do not delete or clean the source. Compare `git diff`, `git diff
--cached`, the selected feature file and progress in each pair. Check
project-specific ignored evidence paths separately. Do not transfer live
PID files, databases, credentials, absolute-path caches or dependency links.
Review pending decisions and hunt evidence before resuming. External
state or approvals tied to the original checkout do not transfer. Set the
intended upstream explicitly before any later publication. Verify local Git
identity, hooks and configuration because a clone does not copy local settings.

## Configure the project and install dependencies

Review and commit the sandbox configuration as a project owner before
freezing a batch. For an existing build, preserve unfinished work, inspect
any outstanding frozen changes and stop for human review of unintended
changes. Stage and commit **only** the reviewed configuration, using
`git commit --only -- autobuild.json` after reviewing that file. Keep
the correct branch, features, progress and state paths in each clone.
Use the [service example](integration/cherry-crm.json) as a reference for
pgvector, a fixed loopback port and shared memory. Set the referenced
environment variable securely on the host. Existing tests need no port edits.
Use this sandbox block for a Node project with three independent npm packages.

```json
{
  "sandbox": {
    "runnerImage": "localhost/autobuild-browser:1",
    "cpus": 4, "memory": "8g", "diskGiB": 8,
    "checks": {
      "dependencies": ["node", "/opt/tools/npm-clone.mjs", "check", ".", "server", "client"],
      "browser": ["node", "/opt/tools/browser-smoke.cjs"]
    }
  }
}
```

Set the package list to the project's actual lockfile roots. For npm
workspaces use only the owning root. The operator runs the installation once
per clone before doctor and repeats it after a lockfile, manifest or Node
change. The image carries the CLI, Chromium and its libraries. It does not
cache application dependencies. Install only reviewed package scripts.

```bash
for clone in "$HOME/loop-one" "$HOME/loop-two"; do
  podman run --rm --userns=keep-id -e HOME=/tmp -v "$clone:/project:rw" -w /project \
    localhost/autobuild-browser:1 node /opt/tools/npm-clone.mjs install . server client
done
```

The installer rejects linked node_modules and stamps each install with
Node version, architecture and lockfile/manifest digests. Use project-specific
check commands for other toolchains. Replace host-only preflight paths with
image paths in the reviewed configuration. If frozen browser scripts need a
particular absolute path, provide it in a derived image. Paths inside /tmp
must be prepared at runtime because /tmp is a fresh mount. The generic
browser check launches a real browser but cannot prove every project-specific
browser script will run. Make the check exercise your gate's exact paths.

## Verify before concurrent use

Use the same non-secret account alias for both builds. Sign in with the
selected CLI in Linux. The bundled browser image contains Claude. For
Codex use an image with its CLI installed and select `--backend codex`.
The saved login must be file-based and readable. Use subscription mode
only when the account is actually on a subscription.

```bash
export AUTOBUILD_ACCOUNT_ID=weekly
export AUTOBUILD_BILLING=subscription
cd "$HOME/loop-one"
autobuild doctor --backend claude --peer "$HOME/loop-two"
autobuild status --all
```

Doctor starts two disposable service pods with read-only checkouts. It runs
the configured service and diagnostic commands, checks local login status
and simulates one shared probe without a model request. It waits for two
slots only within its own pair. A busy machine, missing check or failed
probe returns 5. Fix reported failures before starting builds. Successful
probes do not certify live account quotas or a full project gate.

**WSL2 remains unverified until tested on the target distribution.**
Watch user namespace mapping, cgroup v2 delegation, slirp networking, DNS,
nested hunt isolation, PowerShell interop and both disks. Linux containers
share host wall time. Doctor compares wall time against monotonic time over
65 seconds and fails on a jump of 250 ms or more. It cannot detect a constant
offset or a later jump. If timing tests flake, compare Windows and Linux
time, stabilize the host and rerun the check and affected step before
attributing the failure to the sandbox. Keep existing /tmp locks until this
passes. Only then start `autobuild run --backend claude --wait` in each
clone, inspect `status --all` and use `stop <full-run-id>` as needed.
