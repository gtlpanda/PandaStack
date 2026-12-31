// Whether this machine can limit what a run writes. It is asked without the code under test: a fault there must fail, not skip.
import { spawnSync } from 'node:child_process'
import { NO_ISOLATION } from './isolation.mjs'

const MOUNTS = `mount -n -t tmpfs tmpfs /tmp && grep ' / / ' /proc/self/mountinfo | { read -r _ _ _ _ _ options _; mount -n -o "remount,bind,ro\${options#rw}" /; }`
// False, or the reason to skip a test that needs the limit.
export const NO_LIMIT = NO_ISOLATION || (spawnSync('unshare', ['-cnpf', '--keep-caps', '--mount-proc', 'sh', '-c', MOUNTS]).status === 0
  ? false : 'this machine cannot make mounts read-only without root')
