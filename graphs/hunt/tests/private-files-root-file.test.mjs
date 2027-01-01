// A machine can have a plain file in "/", such as the swap file of a virtual machine, and a list of its mounts in /etc/fstab.
// The list is for the machine's own start: nothing in it may decide what a run gets.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import { NO_OWN_ROOT, ROOTS } from './file-limit.mjs'

const FILE = '/a-plain-file', DISK = '/mnt/disks/a disk'
const NO_FSTAB = !fs.existsSync('/etc/fstab') && 'this machine has no /etc/fstab to put another one over'
// A "/" in memory with everything this machine has in its own, and FILE. The home folder in it is a new one, and DISK is
// a mount with a program in it. Arguments: the lines of /etc/fstab, then the command.
const MACHINE = `set -e; PATH=$PATH:/usr/sbin:/sbin; new=/dev/shm; mount -n -t tmpfs tmpfs $new; cd $new
for entry in /* /.[!.]*; do
  [ -e "$entry" ] || [ -L "$entry" ] || continue
  if [ -L "$entry" ]; then cp -P -- "$entry" ".$entry"
  elif [ -d "$entry" ]; then mkdir ".$entry"; mount -n --rbind "$entry" ".$entry"
  else : > ".$entry"; mount -n --bind "$entry" ".$entry"; fi
done
printf 'of the machine' > .${FILE}
umount -n -l ./dev/shm; pivot_root . .; umount -n -l .; cd /
mount -n -t tmpfs tmpfs /dev/shm; mount -n -t tmpfs tmpfs /mnt; mkdir -p /mnt/home /mnt/export /mnt/repo '${DISK}'
mount -n -t tmpfs tmpfs '${DISK}'; printf '#!/bin/sh\necho ran\n' > '${DISK}/tool'; chmod 755 '${DISK}/tool'
[ -z "$1" ] || { printf '%s\n' "$1" > /mnt/fstab; mount -n --bind /mnt/fstab /etc/fstab; }; shift
exec setpriv --inh-caps=-all --ambient-caps=-all --bounding-set=-all "$@"`

// Runs a script in the limit on such a machine: [root, rootProblem, what the script prints]. `fstab`: the lines of its
// list. `refuses`: a pattern of the calls that mount refuses there. `roots`: as limitFiles takes them.
function onMachine({ fstab = '', refuses = null, roots = ['own', 'machine'] }, script) {
  const inner = `import { limitFiles, wrapIsolation, sandboxEnv } from ${JSON.stringify(join(REPO, 'graphs/hunt/skills/bughunt/evidence.mjs'))}
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
const path = process.env.PATH, refuses = ${JSON.stringify(refuses)}
process.env.HOME = '/mnt/home'
if (refuses) {
  fs.mkdirSync('/mnt/bin')
  fs.writeFileSync('/mnt/bin/mount', '#!/bin/sh\\ncase "$*" in ' + refuses + ') printf "mount: the system says no\\\\n       and a hint\\\\n" >&2; exit 32;; esac\\nPATH=\\'' + path + '\\' exec mount "$@"\\n', { mode: 0o755 })
  process.env.PATH = '/mnt/bin:' + path
}
const files = limitFiles(['/mnt/export'], '/mnt/repo', ${JSON.stringify(roots)})
if (!files.args) throw Error(files.problem)
const [program, ...args] = wrapIsolation([process.execPath, '-e', ${JSON.stringify(script)}], 20000, files.args)
const result = spawnSync(program, args, { cwd: '/mnt/export', env: { ...sandboxEnv(), ...files.env }, encoding: 'utf8' })
if (result.status !== 0) throw Error(result.stderr)
console.log(JSON.stringify([files.root, files.rootProblem ?? null, JSON.parse(result.stdout)]))`
  const result = spawnSync('unshare', ['-cm', '--keep-caps', 'sh', '-c', MACHINE, 'sh', fstab, process.execPath, '--input-type=module', '-e', inner], { encoding: 'utf8', timeout: 60_000 })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return JSON.parse(result.stdout)
}
const LOOK = `const fs = require('fs'), code = work => { try { return work() } catch (error) { return error.code } }
console.log(JSON.stringify([code(() => fs.readFileSync('${FILE}', 'utf8')), code(() => { fs.appendFileSync('${FILE}', 'x'); return 'wrote' })]))`

const IN_OWN = ['own', null, ['of the machine', 'EROFS']]

await test('a plain file in "/" is there in a root of its own, and read-only', { skip: NO_OWN_ROOT }, () => {
  assert.deepEqual(onMachine({}, LOOK), IN_OWN)
})
await test('also when /etc/fstab names that file as swap', { skip: NO_OWN_ROOT || NO_FSTAB }, () => {
  assert.deepEqual(onMachine({ fstab: `${FILE} none swap sw 0 0` }, LOOK), IN_OWN)
})

for (const [root, missing] of Object.entries(ROOTS)) await test(`options in /etc/fstab do not change what a run can do in a folder (${root} root)`, { skip: missing || NO_OWN_ROOT || NO_FSTAB }, () => {
  const script = `const fs = require('fs'), disk = ${JSON.stringify(DISK)}
let wrote = 'yes'; try { fs.writeFileSync(disk + '/new', '') } catch (error) { wrote = error.code }
const { stdout, error } = require('child_process').spawnSync(disk + '/tool', { encoding: 'utf8' }); console.log(JSON.stringify([error?.code ?? stdout.trim(), wrote]))`
  const fstab = `tmpfs ${DISK.replace(' ', '\\040')} tmpfs noexec 0 0`
  assert.deepEqual(onMachine({ fstab, roots: [root] }, script), [root, null, ['ran', 'EROFS']])
})

await test('when the system refuses a file, the record says at which step and what the system said', { skip: NO_OWN_ROOT }, () => {
  for (const [step, refuses] of [['file in the new root', `*"--bind ${FILE} "*`], ['remount read-only', `*remount*" ${FILE}"`]]) {
    assert.deepEqual(onMachine({ refuses }, LOOK), ['machine', `the files outside the run could not be made read-only: ${FILE} (${step}): mount: the system says no and a hint`, IN_OWN[2]])
  }
})
