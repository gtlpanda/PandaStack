// install-opened-binding-warning.test.mjs - install.sh warns when the Claude settings file in effect does not run the
// review gate after Bash calls (PostToolUse and PostToolUseFailure): without them no PR an agent opens is bound
// (opened-record.mjs) and none merges by itself under autoMerge "all" (S2a hunt r3). Isolated HOME and
// CLAUDE_CONFIG_DIR. Run by scripts/test-workflow.mjs.
import { join } from 'node:path'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { test, REPO } from '../scripts/workflow-harness.mjs'

const WARNING = 'warn: settings.json does not run the review gate after Bash calls, so no PR an agent opens is bound and none merges by itself under autoMerge "all"'
const GROUP = JSON.parse(readFileSync(join(REPO, 'settings.json'), 'utf8')).hooks.PostToolUse[0]

function install(settings) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'install-binding-')))
  try {
    const claude = join(root, 'home', '.claude')
    mkdirSync(claude, { recursive: true })
    if (settings !== null) writeFileSync(join(claude, 'settings.json'), JSON.stringify(settings))
    const env = { ...process.env, HOME: join(root, 'home'), CLAUDE_CONFIG_DIR: claude, HARNESS_NO_GIT_CONFIG: '1', PANDASTACK_CODEX_BIN: join(root, 'no-such-codex') }
    for (const k of ['PANDASTACK_BIN_DIR', 'PANDASTACK_CODEX_SKILLS_DIR', 'PANDASTACK_CODEX_HOME', 'CODEX_HOME', 'PANDASTACK_REVIEW_GATE']) delete env[k]
    const r = spawnSync('bash', [join(REPO, 'install.sh'), '--claude', '--skip=settings.json,CLAUDE.md'], { encoding: 'utf8', env, timeout: 180000 })
    assert.equal(r.status, 0, r.stderr)
    return r
  } finally { rmSync(root, { recursive: true, force: true }) }
}
const warned = r => r.stderr.split('\n').filter(l => l === WARNING).length

await test('the repo settings.json runs the gate after every Bash call, success or failure', () => {
  const ours = JSON.parse(readFileSync(join(REPO, 'settings.json'), 'utf8')).hooks
  for (const event of ['PreToolUse', 'PostToolUse', 'PostToolUseFailure']) {
    assert.deepEqual(ours[event].map(g => [g.matcher, g.hooks.map(h => h.command)]), [['Bash', ['node "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/bughunt/gate.mjs"']]], event)
  }
})

await test('a skipped settings.json without the post hooks warns once, naming both events and the entry to add', () => {
  for (const settings of [null, { hooks: { PreToolUse: [GROUP] } }, { hooks: { PreToolUse: [GROUP], PostToolUse: [GROUP] } }]) {
    const r = install(settings)
    assert.equal(warned(r), 1, `${JSON.stringify(settings)}\n${r.stderr}`)
    assert.ok(r.stderr.includes('hooks.PostToolUse and to hooks.PostToolUseFailure') && r.stderr.includes(JSON.stringify(GROUP)), r.stderr)
  }
})

await test('a skipped settings.json that registers both post hooks does not warn', () => {
  assert.equal(warned(install({ hooks: { PreToolUse: [GROUP], PostToolUse: [GROUP], PostToolUseFailure: [GROUP] } })), 0)
})
