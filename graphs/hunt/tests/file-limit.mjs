// Whether this machine can limit what a run writes. It is asked without the code under test: a fault there must fail, not skip.
import { spawnSync } from 'node:child_process'
import { NO_ISOLATION } from './isolation.mjs'

const MOUNTS = `mount -n -t tmpfs tmpfs /tmp && grep ' / / ' /proc/self/mountinfo | { read -r _ _ _ _ _ options _; mount -n -o "remount,bind,ro\${options#rw}" /; }`
// False, or the reason to skip a test that needs the limit.
export const NO_LIMIT = NO_ISOLATION || (spawnSync('unshare', ['-cnpf', '--keep-caps', '--mount-proc', 'sh', '-c', MOUNTS]).status === 0
  ? false : 'this machine cannot make mounts read-only without root')
// Old kernels make no overlay in a user namespace. There such a folder comes back as it is.
export const NO_OVERLAY = NO_LIMIT || (spawnSync('unshare', ['-cnpf', '--keep-caps', '--mount-proc', 'sh', '-c',
  'mount -n -t tmpfs tmpfs /tmp && mkdir /tmp/a /tmp/b /tmp/c && mount -n -t overlay -o lowerdir=/tmp/a:/tmp/b overlay /tmp/c']).status === 0
  ? false : 'this machine cannot make overlays without root')
