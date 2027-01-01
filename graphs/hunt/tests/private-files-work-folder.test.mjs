// A machine can have a /work folder of its own. A limited run then works in /work-2/suite, and the tests of the limit must
// pass there as they do anywhere else.
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import { NO_ISOLATION } from './isolation.mjs'

const TESTS = join(REPO, 'graphs/hunt/tests')
// A "/" in memory with everything this machine has in its own, and one more folder. Arguments: the name of that folder,
// then the command.
const MACHINE = `set -e; PATH=$PATH:/usr/sbin:/sbin; new=/dev/shm; mount -n -t tmpfs -o mode=755 tmpfs $new; cd $new
for entry in /* /.[!.]*; do
  [ -e "$entry" ] || [ -L "$entry" ] || continue
  if [ -L "$entry" ]; then cp -P -- "$entry" ".$entry"
  elif [ -d "$entry" ]; then mkdir ".$entry"; mount -n --rbind "$entry" ".$entry"
  else : > ".$entry"; mount -n --bind "$entry" ".$entry"; fi
done
mkdir -p ".$1"; shift
umount -n -l ./dev/shm; pivot_root . .; umount -n -l .; cd /
exec setpriv --inh-caps=-all --ambient-caps=-all --bounding-set=-all "$@"`

// Runs node on such a machine, with a home folder that has no mounts in it, so that a run can get a root of its own.
async function onMachineWith(folder, args) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'work-folder-')))
  try {
    return await new Promise(done => execFile('unshare', ['-cm', '--keep-caps', 'sh', '-c', MACHINE, 'sh', folder, process.execPath, ...args],
      { cwd: REPO, env: { ...process.env, HOME: home }, timeout: 100_000, killSignal: 'SIGKILL' },
      (error, stdout, stderr) => done({ failed: Boolean(error), killed: Boolean(error?.killed), output: stdout + stderr })))
  } finally { rmSync(home, { recursive: true, force: true }) }
}
// Runs a test file of this repo there: the names of the tests that passed, and all it printed.
async function testsOnMachineWith(folder, file) {
  const { killed, output } = await onMachineWith(folder, [join(TESTS, file)])
  assert.equal(killed, false, `${file} did not finish on a machine with ${folder}:\n${output}`)
  return { passed: [...output.matchAll(/^ {2}ok {3}(.+)$/gm)].map(([, name]) => name), output }
}

// False, or the reason why no such machine can be made here, or why no run gets a root of its own on it.
async function noMachine() {
  const ask = `import * as limit from ${JSON.stringify(join(TESTS, 'file-limit.mjs'))}; console.log(JSON.stringify(limit.NO_OWN_ROOT ?? false))`
  const { failed, output } = await onMachineWith('/other-folder', ['--input-type=module', '-e', ask])
  return failed ? `no machine with one more folder can be made here: ${output}` : JSON.parse(output)
}

await test('the tests of a root of its own pass on a machine that has a /work folder', { skip: NO_ISOLATION || await noMachine() }, async () => {
  const file = 'private-files-root.test.mjs'
  // The same machine with a folder of another name shows which tests can pass on it at all.
  const [other, work] = await Promise.all(['/other-folder', '/work'].map(folder => testsOnMachineWith(folder, file)))
  assert.notEqual(other.passed.length, 0, `no test of ${file} passed on a machine without /work:\n${other.output}`)
  assert.deepEqual(other.passed.filter(name => !work.passed.includes(name)), [],
    `BUGHUNT-F3 tests that pass on a machine without /work fail on the same machine with it:\n${work.output}`)
})
