// HF-05 frozen acceptance: install.sh warns when the Claude settings file in effect will not run
// PandaStack's review gate (skills/bughunt/gate.mjs) because settings.json was skipped.
// Contract: spec/contracts/harness-fixes-hf-05.md.
//
// Every run is fully isolated: HOME and CLAUDE_CONFIG_DIR point into a fresh temp dir, and the
// inherited CLAUDE_CONFIG_DIR, PANDASTACK_* and CODEX_HOME variables are removed, so the real
// ~/.claude, ~/.local/bin, ~/.agents and ~/.codex are never read or written.
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, readlinkSync, realpathSync, symlinkSync,
  lstatSync, existsSync, rmSync,
} from 'node:fs'

const ROOT = realpathSync(process.env.PANDASTACK_CANDIDATE_ROOT || fileURLToPath(new URL('../../', import.meta.url)))
const INSTALL = join(ROOT, 'install.sh')

// The exact first line of the new warning (contract: "Pinned warning").
const PINNED = 'warn: settings.json does not register the PandaStack review gate hook, so the review gate is off in Claude Code'
// The message logged today by merge_settings when skills/bughunt is skipped (stdout).
const EXISTING = 'settings.json: skills/bughunt is skipped, so the review gate hook is not merged'
const GATE_MARK = 'bughunt/gate.mjs'

// The PreToolUse group in the repo's settings.json that runs the gate; the warning prints it compact.
const OURS = JSON.parse(readFileSync(join(ROOT, 'settings.json'), 'utf8'))
const GATE_GROUP = OURS.hooks.PreToolUse.find(g => (g.hooks || []).some(h => String(h.command).includes(GATE_MARK)))
const GATE_JSON = JSON.stringify(GATE_GROUP)

const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const PINNED_LINE = new RegExp(`^${escape(PINNED)}$`, 'gm')
const pinnedCount = text => (text.match(PINNED_LINE) || []).length

// A fresh isolated home per test. Paths are realpath'd so macOS /var -> /private/var cannot differ.
function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hf05-install-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const claude = join(home, '.claude')
  mkdirSync(claude, { recursive: true })
  const env = { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: claude, HARNESS_NO_GIT_CONFIG: '1', PANDASTACK_CODEX_BIN: join(root, 'no-such-codex') }
  for (const k of ['PANDASTACK_BIN_DIR', 'PANDASTACK_CODEX_SKILLS_DIR', 'PANDASTACK_CODEX_HOME', 'CODEX_HOME', 'PANDASTACK_REVIEW_GATE']) delete env[k]
  const run = (args, extra = {}) => {
    const r = spawnSync('bash', [INSTALL, ...args], { encoding: 'utf8', env: { ...env, ...extra }, timeout: 180000 })
    assert.equal(r.error, undefined, `install.sh could not run: ${r.error}`)
    return r
  }
  return { root, home, claude, settings: join(claude, 'settings.json'), run }
}

const ok = r => assert.equal(r.status, 0, `install.sh exited ${r.status}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`)

function assertWarned(r, effectivePath) {
  ok(r)
  assert.equal(pinnedCount(r.stderr), 1,
    `HF-05 expected the pinned warning line exactly once on stderr:\n  ${PINNED}\nstderr was:\n${r.stderr}`)
  assert.equal(pinnedCount(r.stdout), 0, 'HF-05 the warning goes to stderr, not stdout')
  assert.ok(r.stderr.includes(GATE_JSON),
    `HF-05 the warning must print the gate hook group as one compact JSON line:\n  ${GATE_JSON}\nstderr was:\n${r.stderr}`)
  assert.ok(r.stderr.includes('${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/bughunt/gate.mjs'),
    'HF-05 the hook command must be printed unexpanded')
  assert.ok(r.stderr.includes('hooks.PreToolUse'), 'HF-05 the warning must say the entry goes in hooks.PreToolUse')
  assert.ok(r.stderr.includes(effectivePath),
    `HF-05 the warning must name the settings file in effect (${effectivePath}); stderr was:\n${r.stderr}`)
}

function assertNotWarned(r) {
  ok(r)
  assert.equal(pinnedCount(r.stderr) + pinnedCount(r.stdout), 0,
    `HF-05 the review gate warning must not appear here\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`)
}

const userSettings = (withGate) => JSON.stringify(
  withGate ? { model: 'sonnet', hooks: { PreToolUse: [GATE_GROUP] } } : { model: 'sonnet' }, null, 2) + '\n'

// A settings.json that is a symlink into the person's own config repo (outside PandaStack).
function foreignLink(fx, withGate) {
  const target = join(fx.root, 'my-config', 'claude', 'settings.json')
  mkdirSync(join(target, '..'), { recursive: true })
  writeFileSync(target, userSettings(withGate))
  symlinkSync(target, fx.settings)
  return { target, bytes: readFileSync(target) }
}

test('sanity: the repo settings.json registers the gate group the warning prints', () => {
  assert.ok(GATE_GROUP, 'settings.json hooks.PreToolUse must hold a group that runs bughunt/gate.mjs')
  assert.equal(GATE_GROUP.matcher, 'Bash')
  assert.equal(GATE_JSON,
    '{"matcher":"Bash","hooks":[{"type":"command","command":"node \\"${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/bughunt/gate.mjs\\"","timeout":30}]}')
})

// ---- warning cases ----

test('W1 --skip=settings.json,CLAUDE.md with no settings file: exit 0 and the warning', (t) => {
  const fx = fixture(t)
  const r = fx.run(['--claude', '--skip=settings.json,CLAUDE.md'])
  assertWarned(r, fx.settings)
  assert.equal(existsSync(fx.settings), false, 'a skipped settings.json is never created')
})

test('W2 --dry-run --skip=settings.json: the same warning, and nothing is written', (t) => {
  const fx = fixture(t)
  const r = fx.run(['--claude', '--dry-run', '--skip=settings.json'])
  assertWarned(r, fx.settings)
  assert.equal(existsSync(fx.settings), false)
  assert.equal(existsSync(join(fx.claude, 'skills')), false, 'dry-run links nothing')
})

test('W3 settings.json is a symlink to a foreign file without the hook, skipped: warning names the target; the file is untouched', (t) => {
  const fx = fixture(t)
  const { target, bytes } = foreignLink(fx, false)
  const r = fx.run(['--claude', '--skip=settings.json'])
  assertWarned(r, target)
  assert.ok(lstatSync(fx.settings).isSymbolicLink(), 'the link stays a link')
  assert.equal(readlinkSync(fx.settings), target, 'the link still points at the person\'s file')
  assert.deepEqual(readFileSync(target), bytes, 'HF-05 never modifies the person\'s settings file')
})

test('W4 settings.json is a regular file of the person\'s own without the hook, skipped: warning; the file is untouched', (t) => {
  const fx = fixture(t)
  writeFileSync(fx.settings, userSettings(false))
  const bytes = readFileSync(fx.settings)
  const r = fx.run(['--claude', '--skip=settings.json'])
  assertWarned(r, fx.settings)
  assert.deepEqual(readFileSync(fx.settings), bytes)
})

test('W5 plain ./install.sh with Codex present (~/.agents) and --skip=settings.json: the warning appears exactly once', (t) => {
  const fx = fixture(t)
  mkdirSync(join(fx.home, '.agents'))
  const r = fx.run(['--skip=settings.json'])
  assertWarned(r, fx.settings)
  assert.match(r.stdout, /== Codex found: the same as \.\/install\.sh --codex ==/, 'fixture check: the Codex pass ran')
})

test('W6 the warning needs no node: --skip=settings.json with a failing node first on PATH still warns in full', (t) => {
  const fx = fixture(t)
  const shimDir = join(fx.root, 'no-node')
  mkdirSync(shimDir)
  writeFileSync(join(shimDir, 'node'), '#!/bin/sh\necho "node shim: unavailable" >&2\nexit 1\n', { mode: 0o755 })
  const r = fx.run(['--claude', '--skip=settings.json'], { PATH: `${shimDir}:${process.env.PATH}` })
  assertWarned(r, fx.settings)
})

// ---- no-warning cases ----

test('N1 normal install into an empty config dir, run twice: settings.json linked to ours, no warning either time', (t) => {
  const fx = fixture(t)
  assertNotWarned(fx.run(['--claude']))
  assert.equal(readlinkSync(fx.settings), join(ROOT, 'settings.json'))
  const again = fx.run(['--claude'])
  assertNotWarned(again)
  assert.match(again.stdout, /, [1-9][0-9]* already linked/, 'fixture check: the second run found the links in place')
})

test('N2 normal install over a regular file of the person\'s own, run twice: merged with the hook, no warning either time', (t) => {
  const fx = fixture(t)
  writeFileSync(fx.settings, userSettings(false))
  assertNotWarned(fx.run(['--claude']))
  assert.ok(readFileSync(fx.settings, 'utf8').includes(GATE_MARK), 'fixture check: the merge added the gate hook')
  const again = fx.run(['--claude'])
  assertNotWarned(again)
  assert.ok(again.stdout.split('\n').includes('settings.json: your own file already has everything ours adds'),
    `fixture check: the second run found nothing to merge:\n${again.stdout}`)
})

test('N3 normal install over a foreign symlink: replaced by a link to ours, no warning', (t) => {
  const fx = fixture(t)
  foreignLink(fx, false)
  const r = fx.run(['--claude'])
  assertNotWarned(r)
  assert.equal(readlinkSync(fx.settings), join(ROOT, 'settings.json'))
})

test('N4 --dry-run of a normal install (empty dir, own file, foreign link): no warning although nothing is written yet', (t) => {
  for (const setup of ['empty', 'own', 'foreign']) {
    const fx = fixture(t)
    if (setup === 'own') writeFileSync(fx.settings, userSettings(false))
    if (setup === 'foreign') foreignLink(fx, false)
    const r = fx.run(['--claude', '--dry-run'])
    assertNotWarned(r)
  }
})

test('N5 --skip=settings.json where the file in effect already runs the gate: no warning', (t) => {
  for (const setup of ['foreign', 'own']) {
    const fx = fixture(t)
    if (setup === 'foreign') foreignLink(fx, true)
    else writeFileSync(fx.settings, userSettings(true))
    assertNotWarned(fx.run(['--claude', '--skip=settings.json']))
    assertNotWarned(fx.run(['--claude', '--dry-run', '--skip=settings.json']))
  }
})

test('N6 skills/bughunt skipped together with settings.json (by entry or by the whole skills dir): no new warning', (t) => {
  for (const skip of ['--skip=skills/bughunt,settings.json', '--skip=settings.json,skills']) {
    const fx = fixture(t)
    assertNotWarned(fx.run(['--claude', skip]))
    assertNotWarned(fx.run(['--claude', '--dry-run', skip]))
  }
})

test('N7 --skip=skills/bughunt over the person\'s own file: the existing merge message, not the new warning', (t) => {
  const fx = fixture(t)
  writeFileSync(fx.settings, userSettings(false))
  const r = fx.run(['--claude', '--skip=skills/bughunt'])
  assertNotWarned(r)
  assert.ok(r.stdout.split('\n').includes(EXISTING), `the existing message must still be logged:\n${r.stdout}`)
})

test('N8 --codex only: no Claude review gate warning', (t) => {
  const fx = fixture(t)
  const r = fx.run(['--codex'], {
    PANDASTACK_CODEX_SKILLS_DIR: join(fx.home, '.agents', 'skills'),
    PANDASTACK_CODEX_HOME: join(fx.home, '.codex'),
  })
  assertNotWarned(r)
  assert.equal(existsSync(fx.settings), false, 'fixture check: --codex never writes Claude settings')
})

test('N9 --uninstall: no warning', (t) => {
  const fx = fixture(t)
  ok(fx.run(['--claude', '--skip=settings.json']))
  assertNotWarned(fx.run(['--claude', '--uninstall']))
})
