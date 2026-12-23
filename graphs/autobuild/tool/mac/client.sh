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
  init|prepare)
    [[ $# == 1 ]] || fail "$usage"
    if [[ $1 == prepare ]]; then
      installed=$(guest installed)
      if [[ $installed == yes ]]; then guest prepare; exit; fi
      [[ $installed == no ]] || fail "cannot determine guest kit state"
    fi
    # Keep the VM manifest, launcher and guest kit on the same revision.
    revision=$(git -C "$root" rev-parse --verify HEAD)
    git -C "$root" cat-file -e "$revision:graphs/autobuild/tool/mac/prepare.sh" || fail "commit the Mac kit before setup"
    git -C "$root" diff --quiet "$revision" -- graphs/autobuild/tool/mac graphs/autobuild/tool/lib/cli.mjs || fail "use a clean Mac launcher"
    if [[ $1 == init ]]; then
      limactl create --tty=false "$here/pandastack.yaml"
      limactl start --tty=false pandastack
    fi
    git -C "$root" archive --format=tar.gz "$revision" graphs core scripts agent-config.json | guest install
    guest prepare ;;
  start) [[ $# == 1 ]] || fail "$usage"; exec limactl start --tty=false pandastack ;;
  shell) [[ $# -le 2 ]] || fail "$usage"; if [[ $# == 2 ]]; then name "$2"; fi; guest "$@" ;;
  import)
    [[ $# == 2 ]] || fail "$usage"
    name "$2"
    branch=$(git symbolic-ref HEAD) || fail "checkout must have a branch"
    changes=$(git status --porcelain --untracked-files=normal)
    [[ -z $changes ]] || fail "import copies committed history only, use a clean clone"
    git cat-file -e "$branch:autobuild.json" || fail "missing committed autobuild.json at project root"
    base=$(node "$here/import-base.mjs")
    default=$(git symbolic-ref -q refs/remotes/origin/HEAD || true)
    refs=("$branch")
    if [[ -n $base && $base != "$branch" ]]; then refs+=("$base"); fi
    git bundle create - "${refs[@]}" | guest import "$2" "${branch#refs/heads/}" "$base" "$default" ;;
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
