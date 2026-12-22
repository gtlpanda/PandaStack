#!/usr/bin/env bash
# The client passes arguments as separate words. Never evaluate shell text from a project.
set -euo pipefail
umask 077
cd "$HOME"
kit="$HOME/kit/graphs/autobuild/tool"
cli="$kit/bin/autobuild"
# Never treat an existing checkout as a parent directory of a new import.
publish() {
  python3 -c 'import os, sys; os.rename(sys.argv[1], sys.argv[2])' "$1" "$2"
}
case "$1" in
  installed)
    if [[ -d kit ]]; then echo yes; else echo no; fi
    exit ;;
  install)
    [[ ! -e kit && ! -L kit ]] || exit 5
    scratch=$(mktemp -d "$HOME/.install.XXXXXXXX")
    trap 'rm -rf -- "$scratch"' EXIT
    mkdir "$scratch/kit"
    tar -xzf - -C "$scratch/kit"
    test -f "$scratch/kit/graphs/autobuild/tool/mac/prepare.sh"
    publish "$scratch/kit" "$HOME/kit"
    exit ;;
  import)
    dest="$HOME/projects/$2"
    [[ ! -e $dest && ! -L $dest ]] || { echo "Guest project already exists" >&2; exit 5; }
    scratch=$(mktemp -d "$HOME/projects/.import.XXXXXXXX")
    trap 'rm -rf -- "$scratch"' EXIT
    cat > "$scratch/source.bundle"
    git clone -q --branch "$3" "$scratch/source.bundle" "$scratch/clone"
    git -C "$scratch/clone" remote remove origin
    if [[ -n ${4:-} && $4 != "refs/heads/$3" ]]; then
      git -C "$scratch/clone" fetch -q --no-tags "$scratch/source.bundle" "$4:$4"
    fi
    if [[ ${5:-} == refs/remotes/origin/* ]]; then
      git -C "$scratch/clone" symbolic-ref refs/remotes/origin/HEAD "$5"
    fi
    publish "$scratch/clone" "$dest"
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
# Older sandbox-capable kits silently ignore unknown run flags.
for arg in "$@"; do
  if [[ $arg == --site-qa-browser ]] && ! grep -qF -- 'args.includes("--site-qa-browser")' "$kit/lib/cli.mjs"; then
    echo "Guest kit does not support --site-qa-browser; update the guest kit (see MAC.md)" >&2
    exit 5
  fi
done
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
