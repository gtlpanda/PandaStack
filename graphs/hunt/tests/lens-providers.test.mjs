// lens-providers.test.mjs — a split hunt's host wiring: the configured lens assignments
// (autobuild.json "bughuntLensProviders"), the line that says which lenses still await
// another provider, and `intake.mjs graph-input --fill`, which admits only a fill the
// saved ledger allows.
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { test } from '../../../scripts/workflow-harness.mjs'
import { lensAssignments, huntAssignments, awaitingFill, readFillAttempts, recordFillAttempt, FILL_ATTEMPTS } from '../skills/bughunt/lens-providers.mjs'
import { emptyLedger, writeLedger } from '../../../core/skills/findings/findings.mjs'

const INTAKE_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'bughunt', 'intake.mjs')
const HEAD = 'c'.repeat(40)
const MB = 'd'.repeat(40)
const row = (lens, extra = {}) => ({ lens, status: 'covered', note: '', areas: 1, provider: 'codex', ...extra })
const assigned = (lens, to = 'claude') => ({ lens, status: 'not_covered', assignedTo: to, areas: 0, note: `assigned to ${to} by configuration before the hunt; not run here` })
const LEDGER = (extra = {}) => ({
  ...emptyLedger('pr-7'), status: 'done', target: { head: HEAD, mergeBase: MB, base: 'main' },
  coverage: [row('logic'), row('regression'), assigned('security')],
  impact: { head: HEAD, paths: ['src/api.js', 'src/cart.js'], symbols: ['total'] },
  runs: [{ head: HEAD, status: 'done' }], ...extra,
})

console.log('== lens providers: the configured assignments')
await test('no configuration assigns nothing; the lenses for the other provider are kept, its own dropped', () => {
  for (const none of [undefined, null, {}]) assert.deepEqual(lensAssignments(none, 'codex'), {})
  assert.deepEqual(lensAssignments({ security: 'claude', errors: 'codex' }, 'codex'), { security: 'claude' })
  assert.deepEqual(lensAssignments({ security: 'claude' }, 'claude'), {})
})
await test('a malformed configuration is refused, naming the key, before any hunt starts', () => {
  for (const bad of [['security'], 'security', 7, true, { secrets: 'claude' }, { security: 'gemini' }, { security: null }, { security: ['claude'] }]) {
    assert.throws(() => lensAssignments(bad, 'codex'), /bughuntLensProviders/, JSON.stringify(bad))
  }
})

await test('only a discover hunt leaves lenses assigned; a repair hunt runs every lens and says so', () => {
  assert.deepEqual(huntAssignments({ security: 'claude' }, 'codex', 'discover'), { elsewhere: { security: 'claude' }, note: null })
  for (const mode of ['propose', 'fix']) {
    assert.deepEqual(huntAssignments({ security: 'claude' }, 'codex', mode),
      { elsewhere: {}, note: `bughuntLensProviders applies to discover hunts only; this ${mode} hunt runs every lens on codex` })
    assert.deepEqual(huntAssignments(undefined, 'codex', mode), { elsewhere: {}, note: null })
    assert.throws(() => huntAssignments({ security: 'gemini' }, 'codex', mode), /bughuntLensProviders/)
  }
})

console.log('== lens providers: what still awaits another provider')
await test('a finished hunt with assigned lenses names them per provider with the merge-base to fill at', () => {
  const ledger = LEDGER({ coverage: [row('logic'), assigned('security'), assigned('errors')] })
  assert.deepEqual(awaitingFill(ledger), [
    `HUNT: awaiting security,errors on claude (assigned by configuration before the hunt); key=pr-7 head=${HEAD} mergeBase=${MB}; from this checkout, in Claude Code: /bughunt --fill security,errors --base ${MB}`,
  ])
})
await test('a lens a fill already started on that provider at this head is not offered again, saved or not', () => {
  const ledger = LEDGER({ coverage: [row('logic'), assigned('security'), assigned('errors')] })
  const gone = 'HUNT: security already started on claude by a fill at this head and is not offered again; it stays not covered: a new hunt is the owner\'s decision'
  for (const [l, attempts] of [
    [ledger, [{ head: HEAD, provider: 'claude', lenses: ['security'] }]],
    [{ ...ledger, runs: [...ledger.runs, { head: HEAD, status: 'escalate', fill: { lenses: ['security'], provider: 'claude' } }] }, []],
  ]) {
    const lines = awaitingFill(l, attempts)
    assert.equal(lines.length, 2)
    assert.match(lines[0], /^HUNT: awaiting errors on claude .* \/bughunt --fill errors --base /)
    assert.equal(lines[1], gone)
  }
  assert.equal(awaitingFill(ledger, [{ head: 'e'.repeat(40), provider: 'claude', lenses: ['security'] }, { head: HEAD, provider: 'codex', lenses: ['security'] }]).length, 1,
    'a fill at another head, or on another provider, does not count')
})
await test('nothing awaits when no lens is assigned, or the hunt did not finish', () => {
  assert.deepEqual(awaitingFill(LEDGER({ coverage: [row('logic')] })), [])
  assert.deepEqual(awaitingFill(LEDGER({ status: 'escalate' })), [])
  assert.deepEqual(awaitingFill(null), [])
})

console.log('== lens providers: graph-input --fill')
// A state dir as intake makes one, <root>/bughunt/<key>; the fill record sits beside it, shared by every key.
// rmSync(dirname(dirname(dir))) removes the whole root.
function stateDir(ledger = LEDGER(), root = mkdtempSync(join(tmpdir(), 'hunt-fill-input-')), key = 'pr-7') {
  const dir = join(root, 'bughunt', key)
  mkdirSync(dir, { recursive: true })
  writeLedger(join(dir, 'ledger.json'), { ...ledger, key })
  writeFileSync(join(dir, 'intake.json'), JSON.stringify({ key, target: { head: HEAD, mergeBase: MB, base: 'main' } }))
  return dir
}
const rootOf = dir => dirname(dirname(dir))
const graphInput = (dir, ...flags) => spawnSync('node', [INTAKE_SCRIPT, 'graph-input', dir, ...flags], { encoding: 'utf8' })
await test('a fill the ledger allows carries only, provider, and the earlier impact into the graph input', () => {
  const dir = stateDir()
  try {
    const r = graphInput(dir, '--fill', 'security', '--provider', 'claude')
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /^GRAPH INPUT: OK /m)
    const input = JSON.parse(readFileSync(join(dir, 'input.json'), 'utf8'))
    assert.deepEqual([input.only, input.provider, input.priorImpact], [['security'], 'claude', LEDGER().impact])
    assert.deepEqual(input.prior, [])
    assert.deepEqual(readFillAttempts(dir).map(a => [a.head, a.provider, a.lenses]), [[HEAD, 'claude', ['security']]], 'recorded before the fill runs')
  } finally { rmSync(rootOf(dir), { recursive: true, force: true }) }
})
await test('a fill that started is never started again on that provider, even when it stopped before it was saved', () => {
  const dir = stateDir()
  try {
    assert.equal(graphInput(dir, '--fill', 'security', '--provider', 'claude').status, 0)
    rmSync(join(dir, 'input.json'))
    const again = graphInput(dir, '--fill', 'security', '--provider', 'claude')
    assert.equal(again.status, 1)
    assert.match(again.stderr, /a fill run cannot start: security was already started on claude by a fill at this head; it is never started there again/)
    assert.equal(existsSync(join(dir, 'input.json')), false)
    assert.equal(readFillAttempts(dir).length, 1, 'a refused fill records nothing')
    writeFileSync(join(rootOf(dir), 'bughunt', FILL_ATTEMPTS, 'notes.txt'), '')
    assert.match(graphInput(dir, '--fill', 'security', '--provider', 'claude').stderr, /notes\.txt is not a fill record; the fill record must not be edited/)
  } finally { rmSync(rootOf(dir), { recursive: true, force: true }) }
})
await test('a plain graph input carries no fill', () => {
  const dir = stateDir()
  try {
    assert.equal(graphInput(dir).status, 0)
    const input = JSON.parse(readFileSync(join(dir, 'input.json'), 'utf8'))
    assert.deepEqual(['only', 'provider', 'priorImpact'].filter(k => k in input), [])
  } finally { rmSync(rootOf(dir), { recursive: true, force: true }) }
})
await test('a fill the ledger does not allow, or a malformed one, fails and writes no graph input', () => {
  for (const [ledger, flags, why] of [
    [LEDGER(), ['--fill', 'logic', '--provider', 'claude'], /logic is not assigned to claude/],
    [LEDGER(), ['--fill', 'security', '--provider', 'codex'], /security is not assigned to codex/],
    [LEDGER({ status: 'escalate' }), ['--fill', 'security', '--provider', 'claude'], /did not finish/],
    [{ ...emptyLedger('pr-7') }, ['--fill', 'security', '--provider', 'claude'], /no hunt is saved under pr-7/],
    [LEDGER({ target: { head: 'e'.repeat(40), mergeBase: MB } }), ['--fill', 'security', '--provider', 'claude'], /another head/],
    [LEDGER({ target: { head: HEAD, mergeBase: 'f'.repeat(40) } }), ['--fill', 'security', '--provider', 'claude'], /another merge-base/],
    [LEDGER(), ['--fill', 'secrets', '--provider', 'claude'], /fill must name/],
    [LEDGER(), ['--fill', 'security,security', '--provider', 'claude'], /fill must name/],
    [LEDGER(), ['--fill', 'security', '--provider', 'gemini'], /fill must name/],
    [LEDGER(), ['--fill', 'security'], /usage/],
    [LEDGER(), ['--provider', 'claude'], /usage/],
    [LEDGER(), ['--fill', '', '--provider', 'claude'], /usage|fill must name/],
  ]) {
    const dir = stateDir(ledger)
    try {
      const r = graphInput(dir, ...flags)
      assert.notEqual(r.status, 0, flags.join(' '))
      assert.match(r.stdout + r.stderr, why, flags.join(' '))
      assert.equal(existsSync(join(dir, 'input.json')), false, flags.join(' '))
    } finally { rmSync(rootOf(dir), { recursive: true, force: true }) }
  }
})

await test('the fill record is per head, not per key: another key at the same head cannot fill the lens again', () => {
  const first = stateDir()
  const other = stateDir(LEDGER(), rootOf(first), 'detached-cccccccccccc')
  try {
    assert.equal(graphInput(first, '--fill', 'security', '--provider', 'claude').status, 0)
    const again = graphInput(other, '--fill', 'security', '--provider', 'claude')
    assert.match(again.stderr, /security was already started on claude by a fill at this head/)
    assert.equal(existsSync(join(other, 'input.json')), false)
    assert.equal(awaitingFill(JSON.parse(readFileSync(join(other, 'ledger.json'), 'utf8')), readFillAttempts(other)).every(l => !l.includes('awaiting security')), true)
  } finally { rmSync(rootOf(first), { recursive: true, force: true }) }
})
await test('recording a fill is exclusive: a second record of the same head, provider and lens throws, naming it', () => {
  const dir = stateDir()
  try {
    recordFillAttempt(dir, { head: HEAD, provider: 'claude', lenses: ['security'], key: 'pr-7', at: 'now' })
    assert.throws(() => recordFillAttempt(dir, { head: HEAD, provider: 'claude', lenses: ['security'], key: 'x', at: 'now' }), /^Error: security was already started on claude by a fill at this head/)
    recordFillAttempt(dir, { head: HEAD, provider: 'codex', lenses: ['security'], key: 'pr-7', at: 'now' })
    assert.deepEqual(readFillAttempts(dir).map(a => `${a.provider}:${a.lenses}`).sort(), ['claude:security', 'codex:security'])
  } finally { rmSync(rootOf(dir), { recursive: true, force: true }) }
})

console.log('== lens providers: the Codex CLI reads the key from autobuild.json')
await test('a malformed bughuntLensProviders in autobuild.json stops native-cli with exit 12 before intake', () => {
  const repo = mkdtempSync(join(tmpdir(), 'hunt-lens-cli-'))
  const git = (...argv) => spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'core.hooksPath=/dev/null', ...argv], { encoding: 'utf8' })
  try {
    git('init', '-q', '-b', 'main'); git('commit', '-q', '--allow-empty', '-m', 'base'); git('switch', '-qc', 'feat')
    writeFileSync(join(repo, 'a.mjs'), 'export const a = 1\n'); git('add', 'a.mjs'); git('commit', '-qm', 'feat')
    writeFileSync(join(repo, 'autobuild.json'), JSON.stringify({ bughuntLensProviders: { security: 'gemini' } }))
    const r = spawnSync('node', [join(dirname(INTAKE_SCRIPT), 'native-cli.mjs'), '--repo', repo, '--base', 'main', '--codex-bin', '/nonexistent'], { encoding: 'utf8' })
    assert.equal(r.status, 12, r.stdout + r.stderr)
    assert.match(r.stderr, /^bughuntLensProviders\.security must be codex or claude$/m)
    assert.equal(existsSync(join(repo, '.git', 'bughunt')), false, 'no intake ran')
  } finally { rmSync(repo, { recursive: true, force: true }) }
})
