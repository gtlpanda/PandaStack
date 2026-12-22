#!/usr/bin/env bash
set -euo pipefail
umask 077
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../../.." && pwd)
fail() { echo "autobuild mac: $*" >&2; exit 5; }
name() { [[ $1 =~ ^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$ ]] || fail "invalid guest project name"; }
guest() {
  limactl shell --workdir /home pandastack -- bash -c "$(cat "$here/guest.sh")" guest "$@"
}
usage='init | start | prepare | import NAME | shell [NAME] | doctor NAME --peer NAME --backend BACKEND | run NAME --backend BACKEND [flags] | status --all [--json] | stop ID | export NAME FILE'
if [[ $# == 0 || $1 == --help || $1 == help ]]; then
  printf 'autobuild mac %s\nSetup and requirements: %s/MAC.md\n' "$usage" "$here/.."
  exit 0
fi
command -v limactl >/dev/null || fail "install Lima first (brew install lima). See $here/../MAC.md"
case "${1:-}" in
  init)
    [[ $# == 1 ]] || fail "$usage"
    # Only the Mac bridge and its CLI may be newer than the pinned kit.
    revision=$(git -C "$root" rev-parse --verify HEAD)
    limactl create --tty=false "$here/pandastack.yaml"
    limactl start --tty=false pandastack
    git -C "$root" archive "$revision" graphs core scripts agent-config.json | guest install
    COPYFILE_DISABLE=1 tar -C "$here/.." -cf - lib/cli.mjs mac/{prepare.sh,guest.sh,client.sh,pandastack.yaml} | guest bridge
    guest prepare ;;
  start) [[ $# == 1 ]] || fail "$usage"; exec limactl start --tty=false pandastack ;;
  prepare) [[ $# == 1 ]] || fail "$usage"; guest prepare ;;
  shell) [[ $# -le 2 ]] || fail "$usage"; if [[ $# == 2 ]]; then name "$2"; fi; guest "$@" ;;
  import)
    [[ $# == 2 ]] || fail "$usage"
    name "$2"
    branch=$(git symbolic-ref --short HEAD) || fail "checkout must have a branch"
    changes=$(git status --porcelain)
    [[ -z $changes ]] || fail "import copies committed history only, use a clean clone"
    git bundle create - "refs/heads/$branch" | guest import "$2" "$branch" ;;
  export)
    [[ $# == 3 ]] || fail "$usage"
    name "$2"
    [[ ! -e $3 && ! -L $3 ]] || fail "destination exists"
    file=$(mktemp "$3.XXXXXXXX")
    trap 'rm -f "$file"' EXIT
    guest export "$2" > "$file"
    git bundle list-heads "$file" >/dev/null
    ln "$file" "$3" ;;
  run|doctor)
    name "${2:-}"
    if [[ $1 == doctor ]]; then
      [[ ${3:-} == --peer && ${4:-} != "$2" ]] || fail "$usage"
      name "${4:-}"
    fi
    backend=0
    for ((i=3; i<=$#; i++)); do
      if [[ ${!i} == --backend ]]; then
        index=$((i+1))
        [[ $index -le $# && ( ${!index} == codex || ${!index} == claude ) ]] || fail "$usage"
        backend=$((backend+1))
      fi
    done
    [[ $backend == 1 ]] || fail "$usage"
    guest "$@" ;;
  status) [[ ${2:-} == --all && ( $# == 2 || ( $# == 3 && $3 == --json ) ) ]] || fail "$usage"; guest "$@" ;;
  stop) [[ $# == 2 && $2 =~ ^[0-9a-f]{32}$ ]] || fail "$usage"; guest "$@" ;;
  *) fail "$usage" ;;
esac
