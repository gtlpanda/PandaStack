#!/usr/bin/env bash
# Run only inside the dedicated Debian guest.
set -euo pipefail
cd "$HOME"
cloud-init status --wait || [[ $? == 2 ]]
sudo apt-get update -q
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y podman passt slirp4netns uidmap git dbus-user-session nodejs curl python3
node -e 'const [major,minor]=process.versions.node.split(".").map(Number); if(major<20 || (major===20 && minor<11)) process.exit(1)'
# dbus-user-session may be installed after the first SSH login.
systemctl --user daemon-reload
systemctl --user start dbus.socket
systemctl --user is-active --quiet dbus.socket
export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
test "$(podman info --format '{{.Host.Security.Rootless}} {{.Host.CgroupManager}}')" = 'true systemd'
state="$HOME/.local/state/pandastack/autobuild"
umask 077
mkdir -p "$state" "$HOME/projects"
if [[ ! -e "$state/capacity.json" ]]; then
  ( set -C; echo '{"maxLoops":2}' > "$state/capacity.json" )
fi
podman pull docker.io/pgvector/pgvector:pg17
cd "$HOME/kit/graphs/autobuild/tool"
podman build -t localhost/autobuild-node24:1 -f integration/Containerfile integration
podman build -t localhost/autobuild-browser:1 -f integration/Containerfile.browser integration
