#!/bin/sh
# Makes every file outside a run read-only to it, and its shared folders private and empty. evidence.mjs puts this text in
# front of the command it runs in a mount namespace of its own (`unshare --mount-proc`), so no mount here is ever seen
# outside the run. Arguments: the folder for its bookkeeping, then two lists, each the number of its arguments and pairs:
# the places (kind and path, a folder before what lies in it) and the links in shared folders (path and target). What
# follows stays for the command. The kinds of a place:
#   own      a folder of the run: it writes there
#   needed   a folder from a shared one that the run reads
#   private  a shared folder: empty, in memory
#   view     a cache or the settings of the user: the run sees it and can write, but what it writes stays in memory and
#            ends with the run
# Any step that fails ends the run with exit 125 before the command starts, except a view: that folder stays read-only.
# Nothing is ever deleted here: at the end a new empty folder is mounted over the bookkeeping.
fail() { echo "the files outside the run could not be made read-only: $1" >&2; exit 125; }
# mount and umount keep no list of their own (-n): it would be in the run's /run.
private_folder() { mount -n -t tmpfs -o mode=1777,nosuid,nodev tmpfs "$1" || fail "$1"; }
stash=${1:?}; shift
mounts=$(cat /proc/self/mountinfo) || fail /proc/self/mountinfo
private_folder "$stash"
mkdir "$stash/empty" || fail "$stash"

# keep <number> <path>: holds a folder in the stash, with the write permission it has now.
keep() { mkdir "$stash/$1" && mount -n --bind "$2" "$stash/$1" || fail "$2"; }
# A cache with a mount in it cannot be held. It stays as it is, read-only, and gets no view.
views=' '
keep_view() { mkdir "$stash/$1" || fail "$2"; if mount -n --bind "$2" "$stash/$1" 2>/dev/null; then views="$views$1 "; fi; }
put_back() { mkdir -p "$2" && mount -n --bind "$stash/$1" "$2" && umount -n "$stash/$1" || fail "$2"; }
# Through an overlay a socket or a named pipe of the user leads nowhere, also one that is made later. Without it the
# folder comes back as it is.
put_back_needed() {
  mkdir -p "$2" || fail "$2"
  if mount -n -t overlay -o "ro,lowerdir=$stash/$1:$stash/empty" overlay "$2" 2>/dev/null; then umount -n "$stash/$1" || fail "$2"; else put_back "$1" "$2"; fi
}
# The path goes through the stash, because the options of an overlay give a meaning to some characters.
view() {
  new=$stash/new-$1
  mkdir "$new" && private_folder "$new" && mkdir "$new/files" "$new/work" && mkdir -p "$2" || fail "$2"
  if mount -n -t overlay -o "userxattr,lowerdir=$stash/$1,upperdir=$new/files,workdir=$new/work" overlay "$2" 2>/dev/null; then umount -n "$stash/$1" || fail "$2"; else put_back "$1" "$2"; fi
  umount -n "$new" || fail "$2"
}

# The lists stay in the arguments, because a path can hold any character. pair <n> <arguments>: sets first to
# argument n and second to the one after it.
pair() { shift "$1"; first=$1; second=$2; }
places=$1; links_at=$((places + 2)); pair "$links_at" "$@"; links=$first
# hold <kind> <keep or keep_view> <arguments>: keeps every place of that kind.
hold() {
  wanted=$1; keeper=$2; shift 2
  i=2; while [ $i -le "$places" ]; do
    pair "$i" "$@"
    if [ "$first" = "$wanted" ]; then "$keeper" "$i" "$second"; fi
    i=$((i + 2))
  done
}
hold own keep "$@"

# Every other mount becomes read-only. A path is written with \040 for a space; other codes are not expected.
# Of mounts at one path only the last can be reached, and the others would be refused.
mounts=$(printf '%s\n' "$mounts" | awk '{ last[$5] = $0 } END { for (path in last) print last[path] }') && [ -n "$mounts" ] || fail 'the list of mounts'
printf '%s\n' "$mounts" | while read -r _ _ _ _ target options _; do
  case $target in /proc|/proc/*) continue;; *\\0[!4]*|*\\04[!0]*|*\\[!0]*) fail "$target";; esac
  case ",$options," in *,ro,*) continue;; esac
  while :; do case $target in *'\040'*) target="${target%%'\040'*} ${target#*'\040'}";; *) break;; esac; done
  [ "$target" = "$stash" ] && continue
  # A mount that lies under a private folder, or where this user cannot go, is out of reach for the run as well.
  mount -n -o "remount,bind,ro${options#rw}" "$target" 2>/dev/null || [ ! -e "$target" ] || fail "$target"
done || exit 125

# From here a folder that is held is read-only, because its mount is.
hold needed keep "$@"; hold view keep_view "$@"
i=2; while [ $i -le "$places" ]; do
  pair "$i" "$@"
  case $first in
    own) put_back "$i" "$second";;
    needed) put_back_needed "$i" "$second";;
    private) mkdir -p "$second" && private_folder "$second";;
    view) case $views in *" $i "*) view "$i" "$second";; esac;;
  esac
  i=$((i + 2))
done
private_folder "$stash"
i=2; while [ $i -le "$links" ]; do
  pair $((links_at + i - 1)) "$@"
  [ -L "$first" ] || { mkdir -p "${first%/*}" && ln -s -- "$second" "$first"; } || fail "$first"
  i=$((i + 2))
done
shift $((links_at + links))

# A read-only mount does not stop writes to a device: the run gets terminals of its own, not the user's.
[ ! -d /dev/pts ] || mount -n -t devpts -o newinstance,ptmxmode=0666,mode=0620 devpts /dev/pts || fail /dev/pts
# Go starts nothing without a build cache that it can write.
cache=${GOCACHE:-${HOME-}/.cache/go-build}
case $cache in /*) mkdir -p "$cache" 2>/dev/null;; *) cache=;; esac
[ -w "$cache" ] || { GOCACHE=${TMPDIR:-/tmp}/go-build; export GOCACHE; }
# Chromium ends at its start where it cannot make a folder for its crash reports in ~/.config. That folder can be missing,
# and the home folder is read-only. Only Chromium gets another place: with XDG_CONFIG_HOME, a test that sets a HOME of its
# own would no longer find the settings in it.
[ -w "${HOME-}/.config" ] || { CHROME_CONFIG_HOME=${TMPDIR:-/tmp}/chrome-config; export CHROME_CONFIG_HOME; }
# The working directory still points at the mounts from before.
cd "$PWD" || fail "$PWD"
