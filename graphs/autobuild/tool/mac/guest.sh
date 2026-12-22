#!/usr/bin/env bash
# The client passes arguments as separate words. Never evaluate shell text from a project.
set -euo pipefail
umask 077
cd "$HOME"
kit="$HOME/kit/graphs/autobuild/tool"
cli="$kit/bin/autobuild"
case "$1" in
  install)
    mkdir kit
    tar -xf - -C kit
    exit ;;
  import)
    dest="$HOME/projects/$2"
    [[ ! -e $dest && ! -L $dest ]] || { echo "Guest project already exists" >&2; exit 5; }
    scratch=$(mktemp -d "$HOME/projects/.import.XXXXXXXX")
    trap 'rm -rf -- "$scratch"' EXIT
    cat > "$scratch/source.bundle"
    git clone -q --branch "$3" "$scratch/source.bundle" "$scratch/clone"
    git -C "$scratch/clone" remote remove origin
    mv -n "$scratch/clone" "$dest"
    [[ ! -e "$scratch/clone" ]]
    git -C "$dest" rev-parse HEAD
    exit ;;
  export)
    cd "projects/$2"
    git bundle create - HEAD "$(git symbolic-ref HEAD)"
    exit ;;
  shell)
    if [[ -n ${2:-} ]]; then cd "projects/$2"; fi
    exec bash -l ;;
  prepare) exec bash "$kit/mac/prepare.sh" ;;
  status|stop) exec "$cli" "$@" ;;
esac

# A partially installed or older guest must never interpret the extra flag as a host run.
grep -qF -- 'args.includes("--require-sandbox")' "$kit/lib/cli.mjs" || {
  echo "Guest kit does not support required sandbox mode" >&2
  exit 5
}
op=$1
cd "projects/$2"
shift 2
if [[ $op == doctor ]]; then
  peer="$HOME/projects/$2"
  shift 2
  set -- --peer "$peer" "$@"
fi
# Operator-owned guest settings only. Never source a project file.
if [[ -f "$HOME/.config/pandastack/launch.sh" ]]; then
  # shellcheck disable=SC1091
  source "$HOME/.config/pandastack/launch.sh"
fi
exec "$cli" "$op" "$@" --require-sandbox
