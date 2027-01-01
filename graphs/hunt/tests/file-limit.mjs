// Whether this machine can limit what a run writes. It is asked without the code under test: a fault there must fail, not skip.
import { spawnSync } from 'node:child_process'
import { NO_ISOLATION } from './isolation.mjs'

const MOUNTS = `mount -n -t tmpfs tmpfs /tmp && grep ' / / ' /proc/self/mountinfo | { read -r _ _ _ _ _ options _; mount -n -o "remount,bind,ro\${options#rw}" / /; }`
// False, or the reason to skip a test that needs the limit.
export const NO_LIMIT = NO_ISOLATION || (spawnSync('unshare', ['-cnpf', '--keep-caps', '--mount-proc', 'sh', '-c', MOUNTS]).status === 0
  ? false : 'this machine cannot make mounts read-only without root')
// Old kernels make no overlay in a user namespace. There such a folder comes back as it is.
export const NO_OVERLAY = NO_LIMIT || (spawnSync('unshare', ['-cnpf', '--keep-caps', '--mount-proc', 'sh', '-c',
  'mount -n -t tmpfs tmpfs /tmp && mkdir /tmp/a /tmp/b /tmp/c && mount -n -t overlay -o lowerdir=/tmp/a:/tmp/b overlay /tmp/c']).status === 0
  ? false : 'this machine cannot make overlays without root')

// A run gets a "/" of its own where the home folder can be a view as a whole. A home folder with a mount in it cannot.
const OWN_ROOT = `set -e; PATH=$PATH:/usr/sbin:/sbin; mount -n -t tmpfs tmpfs /dev/shm; cd /dev/shm; mkdir home new files work root
mount -n --bind "$HOME" home; mount -n -t overlay -o userxattr,lowerdir=home,upperdir=files,workdir=work overlay new
mount -n -t tmpfs tmpfs root; cd root; pivot_root . .`
export const NO_OWN_ROOT = NO_OVERLAY || (spawnSync('unshare', ['-cnpf', '--keep-caps', '--mount-proc', 'sh', '-c', OWN_ROOT]).status === 0
  ? false : 'this machine cannot give a run a root of its own')

// What a limited run has as "/", and why a test of it is skipped. limitFiles takes the name in its list.
export const ROOTS = { own: NO_OWN_ROOT, machine: NO_LIMIT }
