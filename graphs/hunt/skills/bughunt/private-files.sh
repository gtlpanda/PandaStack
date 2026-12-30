#!/bin/sh
# Makes every file outside a run read-only to it, and its shared folders private and empty. evidence.mjs puts this text in
# front of the command it runs in a mount namespace of its own (`unshare --mount-proc`), so no mount here is ever seen
# outside the run. Arguments: the folder for its bookkeeping, then three lists, each a number and its paths: the run's own
# folders, the needed folders that lie in a shared one, the other shared folders. What follows stays for the command.
# Any step that fails ends the run with exit 125 before the command starts.
fail() { echo "the files outside the run could not be made read-only: $1" >&2; exit 125; }
# mount and umount keep no list of their own (-n): it would be in the run's /run.
private_folder() { mount -n -t tmpfs -o mode=1777,nosuid,nodev tmpfs "$1" || fail "$1"; }
stash=$1; shift
mounts=$(cat /proc/self/mountinfo) || fail /proc/self/mountinfo
private_folder "$stash"

# keep <name> <path>: holds a folder in the stash, with the write permission it has now.
keep() { mkdir "$stash/$1" && mount -n --bind "$2" "$stash/$1" || fail "$2"; }
# put_back <name> <path>
put_back() {
  mkdir -p "$2" && mount -n --bind "$stash/$1" "$2" && umount -n "$stash/$1" && rmdir "$stash/$1" || fail "$2"
}

# The lists stay in the arguments, because a path can hold any character. at <n> <arguments>: sets path to argument n.
at() { shift "$1"; path=$1; }
own=$1; needed_at=$((own + 2)); at "$needed_at" "$@"
needed=$path; shared_at=$((needed_at + needed + 1)); at "$shared_at" "$@"
shared=$path

i=1; while [ $i -le "$own" ]; do at $((i + 1)) "$@"; keep "own-$i" "$path"; i=$((i + 1)); done

# Every other mount becomes read-only. A path is written with \040 for a space; other codes are not expected.
printf '%s\n' "$mounts" | while read -r _ _ _ _ target options _; do
  case $target in /proc|/proc/*) continue;; *\\0[!4]*|*\\04[!0]*|*\\[!0]*) fail "$target";; esac
  case ",$options," in *,ro,*) continue;; esac
  while :; do case $target in *'\040'*) target="${target%%'\040'*} ${target#*'\040'}";; *) break;; esac; done
  [ "$target" = "$stash" ] && continue
  # A mount that lies under a private folder, or where this user cannot go, is out of reach for the run as well.
  mount -n -o "remount,bind,ro${options#rw}" "$target" 2>/dev/null || [ ! -e "$target" ] || fail "$target"
done || exit 125

# From here a folder that is held is read-only, because its mount is.
i=1; while [ $i -le "$needed" ]; do at $((needed_at + i)) "$@"; keep "needed-$i" "$path"; i=$((i + 1)); done
i=1; while [ $i -le "$shared" ]; do at $((shared_at + i)) "$@"; mkdir -p "$path"; private_folder "$path"; i=$((i + 1)); done
i=1; while [ $i -le "$needed" ]; do at $((needed_at + i)) "$@"; put_back "needed-$i" "$path"; i=$((i + 1)); done
i=1; while [ $i -le "$own" ]; do at $((i + 1)) "$@"; put_back "own-$i" "$path"; i=$((i + 1)); done
shift $((shared_at + shared))
# A read-only mount does not stop writes to a device: the run gets terminals of its own, not the user's.
[ ! -d /dev/pts ] || mount -n -t devpts -o newinstance,ptmxmode=0666,mode=0620 devpts /dev/pts || fail /dev/pts
# The working directory still points at the mounts from before.
cd "$PWD" || fail "$PWD"
