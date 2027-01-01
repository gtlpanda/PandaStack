// endpoint-leftovers.test.mjs - whatever a named endpoint leaves in the folder it worked in costs at most the test of that one finding:
// the host never waits for it, never follows a link out of it, can remove it, and the next hunt of the branch starts.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import { acceptEndpointTest } from '../skills/bughunt/evidence.mjs'
import { keepEndpointTest, markEndpointTest, removeEndpointFolder, restoreEndpointTests, setAsideEndpointTests } from '../skills/bughunt/endpoint-tests.mjs'

const WORK = realpathSync(mkdtempSync(join(tmpdir(), 'endpoint-leftovers-')))
process.on('exit', () => { spawnSync('chmod', ['-R', 'u+rwx', WORK]); spawnSync('rm', ['-rf', '--', WORK]) })
const HEAD = execFileSync('git', ['-C', REPO, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
const NAME = 'tests/a.test.mjs', TEXT = "import 'node:test'\n", SECRET = join(WORK, 'secret'), ROOT = process.getuid?.() === 0
writeFileSync(SECRET, JSON.stringify({ test_file: NAME, login: 'hunter2' }))

// What a shell leaves in a folder that holds a good test, and why the test is not taken; null when it is, because that costs it nothing.
const TEST = `files/${NAME}`, LEFT = {
  'a folder nobody may write in': ['chmod 555 .', null],
  'a folder nobody may open': ['chmod 000 .', ROOT ? null : /EACCES/],
  'a locked folder below it': ['mkdir -p more/deep && chmod 000 more', null],
  'a test nobody may read': [`chmod 000 ${TEST}`, ROOT ? null : /EACCES/],
  'a folder of tests nobody may open': ['chmod 000 files', ROOT ? null : /EACCES/],
  'a link as its repro.json': [`rm repro.json && ln -s ${SECRET} repro.json`, /a link on the way/],
  'a link as the test': [`rm ${TEST} && ln -s ${SECRET} ${TEST}`, /a link on the way/],
  'a link as a folder of the test': ['mv files real && ln -s real files', /a link on the way/],
  'a link in a circle': [`rm ${TEST} && ln -s a.test.mjs ${TEST}`, /ELOOP/],
  'a pipe as its repro.json': ['rm repro.json && mkfifo repro.json', /not a regular file/],
  'a pipe as the test': [`rm ${TEST} && mkfifo ${TEST}`, /not a regular file/],
  'a folder as the test': [`rm ${TEST} && mkdir ${TEST}`, /not a regular file/],
  'a very large repro.json': ['dd if=/dev/zero of=repro.json bs=1 count=0 seek=50000000', /it has 50000000 bytes/],
  'a very large test': [`dd if=/dev/zero of=${TEST} bs=1 count=0 seek=50000000`, /it has 50000000 bytes/],
  'nothing at all': ['rm -rf repro.json files', /ENOENT/],
  'names the hunt uses': ['mkdir endpoint-tests evidence F1 F1-own && touch F1-own.json adversarial && ln -s .. repro', null],
  'very many files': ['mkdir many && cd many && seq 20000 | xargs touch', null],
  'folders deeper than a path can be': ['i=0; while [ $i -lt 60 ]; do d=$(printf "%0100d" 0); mkdir $d && cd -P $d || exit 1; i=$((i+1)); done', null],
}
function leave(folder, command) {
  mkdirSync(join(folder, dirname(TEST)), { recursive: true }); writeFileSync(join(folder, TEST), TEXT); writeFileSync(join(folder, 'repro.json'), JSON.stringify({ test_file: NAME }))
  const r = spawnSync('sh', ['-c', command], { cwd: folder, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr)
}

let n = 0
for (const [what, [command, why]] of Object.entries(LEFT)) await test(`${what}: ${why ? 'no test' : 'its test counts'}, the folder goes, and the next hunt starts`, async () => {
  const state = join(WORK, `s${n += 1}`), step = join(state, 'native/run/001-endpoint'), work = join(step, 'work')
  mkdirSync(join(state, 'evidence'), { recursive: true }); leave(work, command)
  markEndpointTest(state, 'F1')
  const taken = acceptEndpointTest(work, REPO, HEAD)
  if (why) { assert.match(taken.problem, why); assert.equal(taken.testFile, undefined); assert.doesNotMatch(taken.problem, /hunter2/) }
  else {
    assert.deepEqual(taken, { testFile: NAME, text: TEXT }); keepEndpointTest(state, 'F1', taken)
    assert.deepEqual([readdirSync(join(state, 'repro/F1')).sort(), readFileSync(join(state, 'repro/F1', TEST), 'utf8')], [['files', 'repro.json'], TEXT], 'only the test')
  }
  assert.equal(await removeEndpointFolder(step), true); assert.equal(existsSync(step), false); assert.ok(existsSync(SECRET), 'what a link leads to stays')
  setAsideEndpointTests(state, [], HEAD); assert.equal(existsSync(join(state, 'endpoint-tests/F1')), false)

  // The same where the hunt looks for a test.
  const raw = join(WORK, `r${n}`), testId = (mkdirSync(join(raw, 'evidence'), { recursive: true }), markEndpointTest(raw, 'F1')), finding = { finding_id: 'F1', reproduction_artifact: { written: true, endpoint: 'local', test_id: testId } }
  leave(join(raw, 'repro/F1'), command)
  setAsideEndpointTests(raw, [], HEAD); assert.equal(existsSync(join(raw, 'endpoint-tests/F1')), false); if (existsSync(join(raw, 'repro/F1'))) assert.deepEqual(readdirSync(join(raw, 'repro/F1')), [])
  restoreEndpointTests(raw, [finding]); markEndpointTest(raw, 'F1'); assert.deepEqual(readdirSync(join(raw, 'repro/F1')), [])
})

await test('a locked folder whose record a killed hunt had moved already follows it', () => {
  const dir = join(WORK, 'half'), id = '00000000-0000-4000-8000-000000000001'; mkdirSync(join(dir, 'endpoint-tests'), { recursive: true }); writeFileSync(join(dir, 'endpoint-tests', `F1-${id}.json`), '{}')
  leave(join(dir, 'repro/F1'), 'chmod 555 .'); setAsideEndpointTests(dir, [], HEAD)
  assert.deepEqual([existsSync(join(dir, 'repro/F1')), readdirSync(join(dir, 'endpoint-tests', `F1-${id}`)).sort()], [false, ['files', 'repro.json']])
})
// The find and rm of macOS refuse a folder they are given when they cannot open it, and find then runs nothing for it (measured on macOS 15.8).
// The find of Linux still runs the command. These stand-ins refuse the same way here.
const STRICT = join(WORK, 'strict'); mkdirSync(STRICT)
for (const [tool, start] of [['find', '$1'], ['rm', '$3']]) {
  const real = execFileSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim()
  writeFileSync(join(STRICT, tool), `#!/bin/sh\nif [ -d "${start}" ] && ! { [ -r "${start}" ] && [ -x "${start}" ]; }; then echo "${tool}: ${start}: Permission denied" >&2; exit 1; fi\nPATH="\${PATH#*:}" exec "${real}" "$@"\n`, { mode: 0o755 })
}
for (const mode of [0o000, 0o444, 0o311, 0o555]) for (const strict of [false, true]) await test(`the folder itself with mode ${mode.toString(8).padStart(3, '0')} goes, also with ${strict ? 'tools that refuse to start in it' : 'the tools of this system'}`, async () => {
  const path = process.env.PATH, folder = join(WORK, `top${mode}${strict}`); leave(folder, 'mkdir -p more/deep && chmod 000 more'); chmodSync(folder, mode)
  try { if (strict) process.env.PATH = `${STRICT}:${path}`; assert.equal(await removeEndpointFolder(folder), true); assert.equal(existsSync(folder), false) } finally { process.env.PATH = path }
})
await test('a file that also has a name outside the folder keeps its mode', async () => {
  const folder = join(WORK, 'hard'), mine = join(WORK, 'mine'); mkdirSync(folder); writeFileSync(mine, 'x', { mode: 0o400 }); linkSync(mine, join(folder, 'theirs')); chmodSync(folder, 0o000)
  assert.equal(await removeEndpointFolder(folder), true); assert.equal(statSync(mine).mode & 0o777, 0o400)
})
await test('a folder that cannot be removed is no error', async () => {
  const path = process.env.PATH, folder = join(WORK, 'stays'); mkdirSync(folder)
  try { process.env.PATH = '/nowhere'; assert.equal(await removeEndpointFolder(folder), false) } finally { process.env.PATH = path }
})
