import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { REPO, load, run, test } from '../scripts/workflow-harness.mjs'

const scopeCheck = join(REPO, 'graphs/dev/skills/dev/scope-check.mjs')
const instructions = readFileSync(join(REPO, 'core/agents/checker.md'), 'utf8')
// Before the fix the checker simply ran the second line verbatim.
const wrapper = instructions.match(/```bash\n([\s\S]*?)\n```/)?.[1] ?? '<scope-command>'

async function fixture(name, check) {
  await test(name, async () => {
    const repo = mkdtempSync(join(tmpdir(), "dev scope '"))
    try {
      execFileSync('git', ['init', '-q', repo])
      await check(repo)
    } finally { rmSync(repo, { recursive: true, force: true }) }
  })
}

function checker(prompt) {
  const [mode, line] = prompt.split('\n')
  assert.equal(mode, 'DEV_SCOPE')
  // Record each real invocation independently of the tool-visible stdout.
  const script = 'node() { echo called >&2; command node "$@"; }\n' +
    wrapper.replace('<scope-command>', () => line)
  const r = spawnSync('bash', ['-ec', script], { encoding: 'utf8' })
  assert.equal(r.stderr, 'called\n')
  assert.equal(r.status, 0, r.stdout)
  // Model the reported checker with no process metadata and no retry result.
  const match = /^([^\n]+\n)DEV_SCOPE_EXIT=([012])\n$/.exec(r.stdout)
  return match ? { exit: Number(match[2]), stdout: match[1] } : { exit: -1, stdout: r.stdout }
}

await fixture('a token with no Bash status metadata still reaches the writer', async repo => {
  const { fn } = load(join(REPO, 'graphs/dev/workflows/dev-build.js'))
  const plan = {
    goal: 'edit one file', behavior_changes: [], out_of_scope: [], risks: [], questions: [],
    acceptance: [{ id: 'AC1', criterion: 'edited', protects: 'p', fails_when: 'f', no_claim: 'n' }],
    components: [{ id: 'C1', title: 'edit', files: ['a.js'], depends_on: [], tests: ['t'] }],
  }
  const { calls, result } = await run(fn, {
    scout: [{ reuse: [], must_preserve: [], interfaces: [], edge_cases: [], test_patterns: 'node' }],
    checker: [checker, checker], implementer: [null],
  }, { repo, scopeCheck, plan, planApproved: true }, { allowLeftover: true })
  assert.deepEqual(calls.map(c => c.agentType), ['scout', 'checker', 'implementer', 'checker'], result.reason)
})

await fixture('scope operations preserve one JSON line and the actual exit under errexit', repo => {
  const quote = s => "'" + s.replace(/'/g, "'\\''") + "'"
  function invoke(op, arg, expected) {
    const line = [scopeCheck, op, repo, arg].map(quote).join(' ')
    const { exit, stdout } = checker('DEV_SCOPE\nnode ' + line)
    const data = JSON.parse(stdout)
    assert.equal(exit, expected, stdout)
    assert.equal(stdout, JSON.stringify(data) + '\n')
    return data
  }
  const snapshot = () => invoke('snapshot', JSON.stringify(["owner's.js"]), 0).token
  const first = snapshot()
  assert.deepEqual(invoke('verify', first, 0), { token: first, violations: [], ignored: [] })
  const second = snapshot()
  writeFileSync(join(repo, "sibling's.js"), 'change')
  assert.deepEqual(invoke('verify', second, 1), { token: second, violations: ["sibling's.js"], ignored: [] })
  assert.deepEqual(invoke('verify', 'unknown', 2), { error: 'unknown scope token' })
})
