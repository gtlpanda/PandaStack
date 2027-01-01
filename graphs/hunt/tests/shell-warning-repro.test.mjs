// A shell of the sandbox can warn at each start, for example of a locale that is not installed. That is not the output of the
// test of a finding, so it does not spoil the proof.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import { NO_ISOLATION } from './isolation.mjs'

const SKILL = join(REPO, 'graphs/hunt/skills/bughunt'), WARNING = 'sh: warning: setlocale: cannot change locale'
const put = (file, text, mode = 0o644) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text, { mode }) }

await test('a bug is reproduced where each shell warns at its start', { skip: NO_ISOLATION }, () => {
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
    put(join(state, 'repro/F1/files/tests/sum.test.mjs'), "import assert from 'node:assert/strict'\nimport { test } from 'node:test'\nimport { sum } from '../sum.mjs'\ntest('sum', () => assert.equal(sum(2, 2), 4, 'BUGHUNT-F1 sum subtracts'))\n")
    const { stdout, stderr } = spawnSync(process.execPath, [join(SKILL, 'evidence.mjs'), 'repro', state, 'F1'], { encoding: 'utf8', env })
    assert.match(stdout, /^EVIDENCE: REPRODUCED F1$/m, stdout + stderr)
    const { runs } = JSON.parse(readFileSync(join(state, 'evidence/F1.json'), 'utf8'))
    for (const { log } of runs) assert.ok(!readFileSync(join(state, log.path), 'utf8').includes(WARNING))
  } finally { rmSync(root, { recursive: true, force: true }) }
})
