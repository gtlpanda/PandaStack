import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { REPO, load, run, test } from '../scripts/workflow-harness.mjs'

const expected = String.raw`rc=0
<scope-command> || rc=$?
printf 'DEV_SCOPE_EXIT=%s\n' "$rc"`

function matchesWrapper(text) {
  const blocks = [...text.matchAll(/^```bash\n([\s\S]*?)\n```$/gm)]
  return blocks.length === 1 && blocks[0][1] === expected
}

await test('only the exact documented scope wrapper matches', () => {
  const instructions = readFileSync(join(REPO, 'core/agents/checker.md'), 'utf8')
  const block = ['```bash', expected, '```'].join('\n')
  assert.equal(matchesWrapper(instructions), true)
  for (const other of ['', block + '\n' + block, block.replace('rc=$?', 'rc=0'),
    block.replace('<scope-command>', '<other>'), block.replace('rc=0', 'extra line\nrc=0')]) {
    assert.equal(matchesWrapper(instructions.replace(block, () => other)), false)
  }
})

// Only test-owned literals become executable files. Neither Markdown nor
// workflow prompts supply shell source or arguments to the child process.
async function fixture(name, check) {
  await test(name, async () => {
    const repo = mkdtempSync(join(tmpdir(), "dev scope '"))
    const script = join(repo, 'wrapper.sh')
    const scopeCheck = join(repo, 'scope-check.mjs')
    try {
      writeFileSync(script, expected.replace('<scope-command>', '"$@"') + '\n')
      writeFileSync(scopeCheck, `
        console.error('called')
        console.log(process.argv[2])
        process.exitCode = Number(process.argv[3])
      `)
      function invoke(data, exit) {
        const stdout = JSON.stringify(data)
        const r = spawnSync('bash', ['-e', script, process.execPath, scopeCheck, stdout, String(exit)],
          { encoding: 'utf8' })
        assert.equal(r.stderr, 'called\n')
        assert.equal(r.status, 0, r.stdout)
        assert.equal(r.stdout, stdout + '\nDEV_SCOPE_EXIT=' + exit + '\n')
        const [line, marker] = r.stdout.split('\n')
        return { stdout: line + '\n', exit: Number(marker.split('=')[1]) }
      }
      await check({ repo, scopeCheck, invoke })
    } finally { rmSync(repo, { recursive: true, force: true }) }
  })
}

await fixture('a token with no Bash status metadata still reaches the writer', async ({ repo, scopeCheck, invoke }) => {
  const { fn } = load(join(REPO, 'graphs/dev/workflows/dev-build.js'))
  const plan = {
    goal: 'edit one file', behavior_changes: [], out_of_scope: [], risks: [], questions: [],
    acceptance: [{ id: 'AC1', criterion: 'edited', protects: 'p', fails_when: 'f', no_claim: 'n' }],
    components: [{ id: 'C1', title: 'edit', files: ['a.js'], depends_on: [], tests: ['t'] }],
  }
  const { calls, result } = await run(fn, {
    scout: [{ reuse: [], must_preserve: [], interfaces: [], edge_cases: [], test_patterns: 'node' }],
    checker: [
      () => invoke({ token: 'abc' }, 0),
      () => invoke({ token: 'abc', violations: [], ignored: [] }, 0),
    ], implementer: [null],
  }, { repo, scopeCheck, plan, planApproved: true }, { allowLeftover: true })
  assert.deepEqual(calls.map(c => c.agentType), ['scout', 'checker', 'implementer', 'checker'], result.reason)
  const quote = s => "'" + s.replace(/'/g, "'\\''") + "'"
  const request = (op, arg) => 'DEV_SCOPE\nnode ' + [scopeCheck, op, repo, arg].map(quote).join(' ')
  assert.deepEqual(calls.filter(c => c.agentType === 'checker').map(c => c.prompt),
    [request('snapshot', '["a.js"]'), request('verify', 'abc')])
})

await fixture('scope operations preserve one JSON line and the actual exit under errexit', ({ invoke }) => {
  for (const [data, exit] of [
    [{ token: 'abc' }, 0],
    [{ token: 'abc', violations: [], ignored: [] }, 0],
    [{ token: 'abc', violations: ["sibling's.js"], ignored: [] }, 1],
    [{ error: 'unknown scope token' }, 2],
  ]) {
    assert.deepEqual(invoke(data, exit), { stdout: JSON.stringify(data) + '\n', exit })
  }
})
