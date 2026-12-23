# Concurrent autobuild on macOS

Use `autobuild mac` for isolated loops. A dedicated Lima Linux guest runs the same
rootless Podman supervisor as Linux and WSL2. Each imported project has an
independent Linux Git clone. Each admitted run gets a private pod with its own
loopback, services, runner and temporary files. Admission, account probes,
overlap reports and stop requests share the guest's registry. Host loops and other
VMs are outside that registry and its resource accounting.

## Provision once

Use a trusted PandaStack Git checkout and Lima with Apple Virtualization support.
The supplied configuration requests four CPUs, 5 GiB of memory and a sparse 24 GiB
disk. Check actual free host space before starting. The supervisor measures guest
disk space. Images and large clones can exhaust the Mac's backing volume independently.
The guest disables host directory mounts, agent forwarding and automatic TCP/UDP
port forwarding. No provider login or database is imported from the Mac.

```sh
df -h "$HOME"
brew install lima
autobuild mac init
autobuild mac status --all
```

Init creates a new instance named pandastack. It copies graphs, core, scripts and
agent-config.json from one PandaStack commit. Use a clean launcher and VM manifest. It installs Debian packages and pulls
pgvector PG17, then builds the Node and browser images from the kit. It starts
with two slots. Use `autobuild mac start` after a shutdown. If the archive transfer,
package install or image build fails, retry `autobuild mac prepare` when idle
with the guest running. It restores a missing kit and preserves an installed kit.
The guest kit is a snapshot. Export work before replacing a guest or upgrading its kit.
To upgrade an idle guest, move its `~/kit` directory aside as a backup,
then run `autobuild mac prepare` on the Mac from a clean, updated PandaStack
checkout to install the kit from that commit.

## Prepare independent projects

From each clean local project branch with committed autobuild.json and nonempty
services, import one name per clone. Use two imports of the same branch for a
preflight if needed. No working changes, remotes, ignored dependencies, submodule
checkouts, LFS object cache or uncommitted progress are transferred. The selected
branch history and its final review base enter the guest. For enabled hunts, fetch
the configured base before importing. Named bases retain their original Git refs.
Pinned commits must be ancestors of the imported tip. Existing project names
are never reused. Use trusted code and a dedicated account.

```sh
autobuild mac import first
autobuild mac import second
autobuild mac shell first
```

Repeat the shell step for the second clone. In the guest, set the Git author **in each clone** with `git config user.name`
and `git config user.email` and their values. Install Linux project dependencies.
The kit lives in ~/kit and clones in ~/projects. Use the [Linux setup](WSL.md)
for runner images, login, resource sizing, service secrets and the two required
sandbox.checks arrays. The base Node image has no provider CLI. The supplied
browser image includes Claude. Build a project image containing Codex for Codex
runs. Set sandbox.runnerImage accordingly. Authenticate in the guest and keep
credentials outside the clones. Avoid placing real customer data in fixtures.

For launch settings use a private operator-owned shell file at
~/.config/pandastack/launch.sh **inside the guest**. It runs before doctor and run.
Use export statements for the non-secret AUTOBUILD_ACCOUNT_ID and service variables
declared in the project. Protect the file with mode 600. Keep one guest per trust
boundary. Shared login and usage waits apply within the guest only.

## Security when running site QA

Only for a run that uses the site QA Chromium browser, opt in at launch
with a guest kit that supports the flag.

```sh
autobuild mac run first --backend codex --site-qa-browser
```

**This widens permissions for the whole runner for that run, including the
builder and project commands.** After dropping all capabilities, the supervisor
adds back only `SYS_CHROOT`. Services and doctor receive no additional
capability. The runner keeps no-new-privileges, default seccomp and the
existing hunt-specific /proc policy. Privileged mode stays off.

The flag requires a sandbox, enabled hunts and full delivery mode. Site QA
evidence needs the nested /proc mount available in that configuration.
The launcher refuses hunt-off and PR-first requests and leaves the /proc
rule unchanged. The flag does not start site QA. Omit it for ordinary
builds and browser tests. Project settings and browser probes cannot enable it.
In the measured Lima guest, sandboxed Chromium launched with this one capability.
The explanation that Podman’s seccomp profile gates chroot on SYS_CHROOT
is an untested hypothesis.

## Operate from the Mac

Choose the same explicit backend in both projects. Doctor needs both slots and
matching service ports. Require a passing doctor before launching concurrent builds.
It exercises saved login status, dependencies, browser, network, clock, Git,
private temporary files and account coordination without launching a builder.

```sh
autobuild mac doctor first --peer second --backend codex
# In separate Mac terminals
autobuild mac run first --backend codex
autobuild mac run second --backend codex --no-wait
# Monitor and stop by the full guest ID
autobuild mac status --all --json
autobuild mac stop FULL_GUEST_RUN_ID
```

The ordinary Mac commands still manage host work. Check both registries before
allocating resources. Use stop before closing a terminal and confirm the ID is
gone. Use `autobuild mac shell first` to inspect logs or run
`~/kit/graphs/autobuild/tool/bin/autobuild status` in the clone. Do not shut down
the guest under active builds. When idle use `limactl stop pandastack`.

## Return results

After the run exits, export the guest's committed branch history into a new file
from the destination repository. Uncommitted changes remain in the VM.

```sh
autobuild mac export first ../first.bundle
git bundle verify ../first.bundle
git bundle list-heads ../first.bundle
```

Review and integrate separately. No automatic checkout, push, merge or deploy occurs.

## Disposable integration check

Use a fresh, separate LIMA_HOME, with no credentials, no other runs and two slots.
From graphs/autobuild/tool run `autobuild mac init` then
`PANDASTACK_DISPOSABLE_MAC_TEST=1 node --test integration/mac.test.mjs`.
The fixture uses real PostgreSQL pods and fake model sessions. For guest-side
Linux integration fixtures use a disk-backed TMPDIR under the guest home.
The Linux suite's capacity tests require a fresh state without a capacity override.
Never run the fixture against a working operator guest.
