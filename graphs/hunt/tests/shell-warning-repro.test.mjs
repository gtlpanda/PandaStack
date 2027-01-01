// A shell of the sandbox can warn at each start, for example of a locale that is not installed. That is not the output of the
// test of a finding, so it does not spoil the proof.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import { NO_LIMIT } from './file-limit.mjs'
import { NO_ISOLATION } from './isolation.mjs'

const SKILL = join(REPO, 'graphs/hunt/skills/bughunt'), WARNING = 'sh: warning: setlocale: cannot change locale'
const PRIVATE = 'only for the user'
const put = (file, text, mode = 0o644) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text, { mode }) }

const SUM = "import assert from 'node:assert/strict'\nimport { test } from 'node:test'\nimport { sum } from '../sum.mjs'\ntest('sum', () => assert.equal(sum(2, 2), 4, 'BUGHUNT-F1 sum subtracts'))\n"

// Runs the test of a finding with a `sh` that warns. Returns what the hunt says and the kept outputs of its runs.
function reproduced(testOf) {
  const root = mkdtempSync(join(tmpdir(), 'shell-warning-'))
  try {
    const repo = join(root, 'repo'), env = { ...process.env, PATH: `${join(root, 'shell')}:${process.env.PATH}` }
    const run = (command, args) => {
      const result = spawnSync(command, args, { encoding: 'utf8', env })
      assert.equal(result.status, 0, result.stdout + result.stderr)
      return result.stdout
    }
    const git = (...args) => run('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', ...args])
    put(join(root, 'shell/sh'), `#!/bin/sh\necho "${WARNING}" >&2\nexec /bin/sh "$@"\n`, 0o755)
    put(join(repo, 'sum.mjs'), 'export const sum = (a, b) => a + b\n')
    git('init', '-q', '-b', 'main'); git('add', '.'); git('commit', '-qm', 'base'); git('checkout', '-q', '-b', 'feature')
    put(join(repo, 'sum.mjs'), 'export const sum = (a, b) => a - b\n')
    git('commit', '-qam', 'feature')
    const state = dirname(run(process.execPath, [join(SKILL, 'intake.mjs'), repo]).split('\n')[0])
    put(join(state, 'repro/F1/repro.json'), JSON.stringify({ test_file: 'tests/sum.test.mjs' }))
    put(join(root, 'private'), PRIVATE)
    put(join(state, 'repro/F1/files/tests/sum.test.mjs'), testOf(root))
    const { stdout, stderr } = spawnSync(process.execPath, [join(SKILL, 'evidence.mjs'), 'repro', state, 'F1'], { encoding: 'utf8', env, timeout: 60_000 })
    const { runs } = JSON.parse(readFileSync(join(state, 'evidence/F1.json'), 'utf8'))
    return { said: stdout + stderr, record: JSON.stringify(runs), outputs: runs.map(({ log }) => readFileSync(join(state, log.path), 'utf8')) }
  } finally { rmSync(root, { recursive: true, force: true }) }
}

await test('a bug is reproduced where each shell warns at its start', { skip: NO_ISOLATION }, () => {
  const { said, outputs } = reproduced(() => SUM)
  assert.match(said, /^EVIDENCE: REPRODUCED F1$/m, said)
  for (const output of outputs) assert.ok(!output.includes(WARNING), output)
})

// The run can write in the folder where its output is kept. `change` gets that folder as `dir`; then the run ends without a
// receipt, which is when the hunt looks at what the sandbox said.
const tampers = change => `import * as fs from 'node:fs'
for (const pid of fs.readdirSync('/proc').filter(name => /^\\d+$/.test(name))) {
  const args = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\\0'), at = args.indexOf('--receipt')
  if (at < 0) continue
  const dir = args[at + 1].replace(/\\/[^/]*$/, '')
  ${change}
  fs.symlinkSync('nowhere', dir + '/capture.json')
  break
}
`
for (const [what, change] of [
  ['a link to a file that the run cannot see', root => `fs.rmSync(dir + '/sandbox.err'); fs.symlinkSync(${JSON.stringify(join(root, 'private'))}, dir + '/sandbox.err')`],
  ['nothing', () => "fs.rmSync(dir + '/sandbox.err')"],
]) await test(`a run that puts ${what} in place of the messages of the sandbox gets nothing out of it`, { skip: NO_LIMIT }, () => {
  const { said, record, outputs } = reproduced(root => tampers(change(root)))
  assert.match(said, /^EVIDENCE: ERROR F1$/m, said)
  assert.doesNotMatch(said, /ENOENT/)
  assert.ok(outputs.length && outputs[0].includes(WARNING), 'the messages of the sandbox are there')
  for (const text of [said, record, ...outputs]) assert.ok(!text.includes(PRIVATE), 'the host copied a file that the run cannot see')
})
