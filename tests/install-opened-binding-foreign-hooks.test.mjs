// install-opened-binding-foreign-hooks.test.mjs - install.sh must warn that the review gate does not run after Bash
// calls when the only PostToolUse and PostToolUseFailure hooks in a skipped settings.json are the person's own.
// Isolated HOME and CLAUDE_CONFIG_DIR. Run by scripts/test-workflow.mjs.
import { join } from 'node:path'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { test, summary, REPO } from '../scripts/workflow-harness.mjs'
import { runsGate } from '../scripts/merge-settings.mjs'

const GATE = JSON.parse(readFileSync(join(REPO, 'settings.json'), 'utf8')).hooks.PreToolUse[0]
const FORMATTER = { matcher: 'Edit', hooks: [{ type: 'command', command: 'my-formatter' }] }
const LOGGER = { hooks: [{ type: 'command', command: 'my-logger' }] }

// brokenNode: a node that exits 1 comes first on PATH.
function install(settings, { brokenNode = false } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'install-binding-foreign-')))
  try {
    const claude = join(root, 'home', '.claude')
    mkdirSync(claude, { recursive: true })
    writeFileSync(join(claude, 'settings.json'), JSON.stringify(settings))
    const env = { ...process.env, HOME: join(root, 'home'), CLAUDE_CONFIG_DIR: claude, HARNESS_NO_GIT_CONFIG: '1', PANDASTACK_CODEX_BIN: join(root, 'no-such-codex') }
    if (brokenNode) {
      mkdirSync(join(root, 'bin'))
      writeFileSync(join(root, 'bin', 'node'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
      env.PATH = `${join(root, 'bin')}:${process.env.PATH}`
    }
    for (const k of ['PANDASTACK_BIN_DIR', 'PANDASTACK_CODEX_SKILLS_DIR', 'PANDASTACK_CODEX_HOME', 'CODEX_HOME', 'PANDASTACK_REVIEW_GATE']) delete env[k]
    const r = spawnSync('bash', [join(REPO, 'install.sh'), '--claude', '--skip=settings.json,CLAUDE.md'], { encoding: 'utf8', env, timeout: 60000 })
    assert.equal(r.status, 0, r.stderr)
    return r
  } finally { rmSync(root, { recursive: true, force: true }) }
}

await test('post hooks that do not run the gate do not silence the binding warning', () => {
  const r = install({ hooks: { PreToolUse: [GATE], PostToolUse: [FORMATTER], PostToolUseFailure: [LOGGER] } })
  assert.ok(r.stderr.includes('does not run the review gate after Bash calls'),
    `no binding warning although neither PostToolUse nor PostToolUseFailure runs the gate; stderr: ${r.stderr}`)
})

const UNBOUND = 'does not run the review gate after Bash calls'

await test('both post events must run the gate: the gate elsewhere in settings.json does not silence the warning', () => {
  const unbound = settings => install(settings).stderr.includes(UNBOUND)
  assert.equal(unbound({ hooks: { PreToolUse: [GATE], PostToolUse: [GATE], PostToolUseFailure: [LOGGER] } }), true, 'after a success only')
  assert.equal(unbound({ hooks: { PreToolUse: [GATE], PostToolUse: [LOGGER], PostToolUseFailure: [GATE] } }), true, 'after a failure only')
  assert.equal(unbound({ hooks: { PreToolUse: [GATE], PostToolUse: [LOGGER, GATE], PostToolUseFailure: [LOGGER, GATE] } }), false, 'both, beside other hooks')
})

await test('with a node that does not run, the hooks are said to be unchecked, never missing', () => {
  const { stderr } = install({ hooks: { PreToolUse: [GATE], PostToolUse: [GATE], PostToolUseFailure: [GATE] } }, { brokenNode: true })
  assert.match(stderr, /warn: node does not run, so .*settings\.json was not checked for the review gate after Bash calls/)
  assert.ok(!stderr.includes(UNBOUND) && !stderr.includes('does not register'), stderr)
})

await test('runsGate: the gate as a command hook of that event, for Bash calls; any other shape is a no', () => {
  const at = groups => runsGate({ hooks: { PostToolUse: groups } }, 'PostToolUse')
  const [hook] = GATE.hooks
  for (const matcher of [undefined, '', '*', 'Bash', 'Edit|Bash', '.*']) assert.equal(at([LOGGER, { matcher, hooks: [hook] }]), true, String(matcher))
  for (const matcher of ['Edit', 'BashOutput', 'bash', '(', 7, null, {}]) assert.equal(at([{ matcher, hooks: [hook] }]), false, String(matcher))
  for (const other of [{ ...hook, type: 'prompt' }, { ...hook, command: 7 }, { ...hook, command: 'node other/gate.mjs' }, null, 'bughunt/gate.mjs', [hook]]) assert.equal(at([{ hooks: [other] }]), false, JSON.stringify(other))
  for (const groups of [undefined, null, {}, 'x', [null], [7], [{}], [{ hooks: hook }]]) assert.equal(at(groups), false, JSON.stringify(groups))
  for (const settings of [null, undefined, 7, '', [], {}, { hooks: null }, { hooks: [GATE] }]) assert.equal(runsGate(settings, 'PostToolUse'), false, JSON.stringify(settings))
  assert.equal(runsGate({ hooks: { PreToolUse: [GATE] } }, 'PostToolUse'), false, 'another event')
})

// The harness only counts failures (scripts/test-workflow.mjs reads the count): report them when run on its own too.
if (summary().fail > 0) process.exitCode = 1
