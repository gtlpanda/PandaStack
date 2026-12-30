// lens-providers.test.mjs — a split hunt's host wiring: the configured lens assignments
// (autobuild.json "bughuntLensProviders") and the line that says what each assigned provider still owes.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { test } from '../../../scripts/workflow-harness.mjs'
import { lensAssignments, huntAssignments, awaitingFill, fillLedgerPath, readFillAttempts, recordFillAttempt, FILL_ATTEMPTS } from '../skills/bughunt/lens-providers.mjs'
import { emptyLedger, writeLedger } from '../../../core/skills/findings/findings.mjs'

const HEAD = 'c'.repeat(40)
const MB = 'd'.repeat(40)
const row = (lens, extra = {}) => ({ lens, status: 'covered', note: '', areas: 1, provider: 'codex', ...extra })
const assigned = (lens, to = 'claude') => ({ lens, status: 'not_covered', assignedTo: to, areas: 0, note: `assigned to ${to} by configuration before the hunt; not run here` })
const LEDGER = (extra = {}) => ({
  ...emptyLedger('pr-7'), status: 'done', target: { head: HEAD, mergeBase: MB, base: 'main' },
  coverage: [row('logic'), row('regression'), assigned('security')], runs: [{ head: HEAD, status: 'done' }], ...extra,
})
const state = mkdtempSync(join(realpathSync(tmpdir()), 'lens-providers-'))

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

console.log('== lens providers: what each assigned provider still owes')
try {
  await test('a finished hunt names, per provider, the one fill of all its lenses with the merge-base to fill at', () => {
    const ledger = LEDGER({ coverage: [row('logic'), assigned('security'), assigned('errors'), assigned('contract', 'codex')] })
    assert.deepEqual(awaitingFill(ledger, state), [
      `HUNT: awaiting security,errors on claude (assigned by configuration before the hunt); key=pr-7 head=${HEAD} mergeBase=${MB}; from this checkout, in Claude Code: /bughunt --fill security,errors --base ${MB}`,
      `HUNT: awaiting contract on codex (assigned by configuration before the hunt); key=pr-7 head=${HEAD} mergeBase=${MB}; from this checkout, in Codex: /bughunt --fill contract --base ${MB}`,
    ])
  })
  await test('a saved fill is named instead of offered again', () => {
    writeLedger(fillLedgerPath(state, HEAD, 'claude'), { ...emptyLedger('pr-7'), status: 'escalate' })
    assert.deepEqual(awaitingFill(LEDGER(), state), [`HUNT: security on claude: its fill is saved (fills/${HEAD}-claude/ledger.json); review-status reads it with this hunt`])
    rmSync(join(state, 'fills'), { recursive: true })
  })
  await test('a saved fill counts only for exactly the lenses it hunted, in any order', () => {
    const save = lenses => writeLedger(fillLedgerPath(state, HEAD, 'claude'), { ...emptyLedger('pr-7'), status: 'escalate', fill: { lenses, provider: 'claude' } })
    const line = (...open) => awaitingFill(LEDGER({ coverage: [row('logic'), ...open.map(lens => assigned(lens))] }), state)[0]
    try {
      save(['security'])
      assert.equal(line('errors', 'security'), `HUNT: errors,security stay not covered: the fill on claude at this head (fills/${HEAD}-claude/ledger.json) hunted security, and there is one fill per head; a new full hunt can cover them`)
      assert.match(line('errors'), /^HUNT: errors stay not covered: .* hunted security,/)
      assert.match(line('security'), /its fill is saved/)
      save(['security', 'errors'])
      assert.match(line('errors', 'security'), /its fill is saved/)
      assert.match(line('security'), /^HUNT: security stay not covered: .* hunted security,errors,/)
    } finally { rmSync(join(state, 'fills'), { recursive: true, force: true }) }
  })
  await test('a fill already started on that provider at this head is never offered again, for any of its lenses', () => {
    const ledger = LEDGER({ coverage: [row('logic'), assigned('security'), assigned('errors')] })
    assert.deepEqual(awaitingFill(ledger, state, [{ head: HEAD, provider: 'claude', lenses: ['security'] }]),
      ['HUNT: security already started on claude by a fill at this head and is not offered again; security,errors stay not covered until a new full hunt covers them'])
    assert.match(awaitingFill(ledger, state, [{ head: 'e'.repeat(40), provider: 'claude', lenses: ['security'] }, { head: HEAD, provider: 'codex', lenses: ['security'] }])[0],
      /^HUNT: awaiting security,errors on claude/, 'a fill at another head, or on another provider, does not count')
  })
  await test('nothing awaits when no lens is assigned, or the hunt did not finish', () => {
    assert.deepEqual(awaitingFill(LEDGER({ coverage: [row('logic')] }), state), [])
    assert.deepEqual(awaitingFill(LEDGER({ status: 'escalate' }), state), [])
    assert.deepEqual(awaitingFill(null, state), [])
  })
} finally {
  rmSync(state, { recursive: true, force: true })
}

console.log('== lens providers: graph-input --fill')
const INTAKE_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'bughunt', 'intake.mjs')
const FINDINGS_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'core', 'skills', 'findings', 'findings.mjs')
const IMPACT = { head: HEAD, paths: ['src/api.js'], symbols: ['total'] }
// A state dir as intake makes one, <root>/bughunt/<key>; the fill record sits beside it, shared by every key.
function stateDir(ledger = LEDGER({ impact: IMPACT }), root = mkdtempSync(join(realpathSync(tmpdir()), 'hunt-fill-input-')), key = 'pr-7') {
  const dir = join(root, 'bughunt', key)
  mkdirSync(dir, { recursive: true })
  writeLedger(join(dir, 'ledger.json'), { ...ledger, key })
  writeFileSync(join(dir, 'intake.json'), JSON.stringify({ key, target: { head: HEAD, mergeBase: MB, base: 'main' } }))
  return dir
}
const rootOf = dir => dirname(dirname(dir))
const graphInput = (dir, ...flags) => spawnSync(process.execPath, [INTAKE_SCRIPT, 'graph-input', dir, ...flags], { encoding: 'utf8' })
const FILL_DIR = dir => dirname(fillLedgerPath(dir, HEAD, 'claude'))
await test('a declined lens is filled like an assigned one, by the other provider and at once with it', () => {
  const declined = { lens: 'errors', status: 'not_covered', declinedBy: 'codex', areas: 0, note: '' }
  const ledger = LEDGER({ impact: IMPACT, coverage: [...LEDGER().coverage, declined], runs: [{ head: HEAD, status: 'done', declined: ['hunt: errors'] }] })
  const dir = stateDir(ledger)
  try {
    for (const [lenses, provider, why] of [['errors', 'codex', /no lens is open to codex/], ['errors', 'claude', /every lens open to claude at once: security,errors/]]) {
      const r = graphInput(dir, '--fill', lenses, '--provider', provider)
      assert.equal(r.status, 1, r.stdout); assert.match(r.stderr, why)
      assert.deepEqual([existsSync(FILL_DIR(dir)), readFillAttempts(dir)], [false, []])
    }
    const r = graphInput(dir, '--fill', 'security,errors', '--provider', 'claude')
    assert.equal(r.status, 0, r.stderr)
  } finally { rmSync(rootOf(dir), { recursive: true, force: true }) }
})
await test('a fill the hunt admits gets a state dir of its own: the intake, only its lenses, the earlier impact, no earlier findings', () => {
  const dir = stateDir(LEDGER({ impact: IMPACT, findings: [] }))
  try {
    const r = graphInput(dir, '--fill', 'security', '--provider', 'claude')
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, new RegExp(`^GRAPH INPUT: OK ${join(FILL_DIR(dir), 'input.json')}$`, 'm'))
    assert.match(r.stdout, new RegExp(`^FILL STATE: ${FILL_DIR(dir)}$`, 'm'))
    const input = JSON.parse(readFileSync(join(FILL_DIR(dir), 'input.json'), 'utf8'))
    assert.deepEqual([input.only, input.provider, input.priorImpact, input.prior], [['security'], 'claude', IMPACT, []])
    assert.equal(input.followUp, true, 'a fill follows up on unread areas too')
    assert.equal(readFileSync(join(FILL_DIR(dir), 'intake.json'), 'utf8'), readFileSync(join(dir, 'intake.json'), 'utf8'))
    assert.equal(existsSync(join(dir, 'input.json')), false, 'the hunt\'s own state is left alone')
    assert.deepEqual(readFillAttempts(dir).map(a => [a.head, a.provider, a.lenses]), [[HEAD, 'claude', ['security']]], 'recorded before the fill runs')
    assert.equal(graphInput(dir).status, 0)
    const plain = JSON.parse(readFileSync(join(dir, 'input.json'), 'utf8'))
    assert.deepEqual(['only', 'provider', 'priorImpact'].filter(k => k in plain), [], 'a plain input carries no fill')
    assert.equal(plain.followUp, true, 'a Claude hunt follows up on unread areas, as the Codex runner does')
  } finally { rmSync(rootOf(dir), { recursive: true, force: true }) }
})
await test('a fill that started is never started again on that provider, even when it stopped before it was saved', () => {
  const dir = stateDir()
  try {
    assert.equal(graphInput(dir, '--fill', 'security', '--provider', 'claude').status, 0)
    rmSync(join(dir, 'fills'), { recursive: true })
    const again = graphInput(dir, '--fill', 'security', '--provider', 'claude')
    assert.equal(again.status, 1)
    assert.match(again.stderr, /a fill run cannot start: security was already started on claude by a fill at this head; it is never started there again/)
    assert.equal(existsSync(join(dir, 'fills')), false)
    assert.equal(readFillAttempts(dir).length, 1, 'a refused fill records nothing')
    writeFileSync(join(rootOf(dir), 'bughunt', FILL_ATTEMPTS, 'notes.txt'), '')
    assert.match(graphInput(dir, '--fill', 'security', '--provider', 'claude').stderr, /notes\.txt is not a fill record; the fill record must not be edited/)
  } finally { rmSync(rootOf(dir), { recursive: true, force: true }) }
})
await test('a fill the hunt does not admit, or a malformed one, fails and writes nothing', () => {
  const two = LEDGER({ coverage: [row('logic'), assigned('security'), assigned('errors')] })
  for (const [ledger, flags, why] of [
    [LEDGER(), ['--fill', 'logic', '--provider', 'claude'], /every lens open to claude at once: security/],
    [two, ['--fill', 'security', '--provider', 'claude'], /every lens open to claude at once: security,errors/],
    [LEDGER(), ['--fill', 'security', '--provider', 'codex'], /no lens is open to codex/],
    [LEDGER({ status: 'escalate' }), ['--fill', 'security', '--provider', 'claude'], /did not finish/],
    [{ ...emptyLedger('pr-7') }, ['--fill', 'security', '--provider', 'claude'], /no hunt is saved under pr-7/],
    [LEDGER({ target: { head: 'e'.repeat(40), mergeBase: MB } }), ['--fill', 'security', '--provider', 'claude'], /another head/],
    [LEDGER({ target: { head: HEAD, mergeBase: 'f'.repeat(40) } }), ['--fill', 'security', '--provider', 'claude'], /another merge-base/],
    [LEDGER(), ['--fill', 'secrets', '--provider', 'claude'], /must name distinct lenses/],
    [LEDGER(), ['--fill', 'security,security', '--provider', 'claude'], /must name distinct lenses/],
    [LEDGER(), ['--fill', 'security', '--provider', 'gemini'], /must name distinct lenses/],
    [LEDGER(), ['--fill', 'security'], /usage/],
    [LEDGER(), ['--provider', 'claude'], /usage/],
    [LEDGER(), ['--fill', '', '--provider', 'claude'], /usage|must name distinct lenses/],
  ]) {
    const dir = stateDir(ledger)
    try {
      const r = graphInput(dir, ...flags)
      assert.notEqual(r.status, 0, flags.join(' '))
      assert.match(r.stdout + r.stderr, why, flags.join(' '))
      assert.deepEqual([existsSync(join(dir, 'input.json')), existsSync(join(dir, 'fills')), readFillAttempts(dir).length], [false, false, 0], flags.join(' '))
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
    assert.equal(existsSync(join(other, 'fills')), false)
    assert.match(awaitingFill(JSON.parse(readFileSync(join(other, 'ledger.json'), 'utf8')), other, readFillAttempts(other))[0], /already started on claude/)
  } finally { rmSync(rootOf(first), { recursive: true, force: true }) }
})
await test('a fill runs only from the hunt\'s own state dir, so its record always lands in the shared place', () => {
  const dir = stateDir()
  try {
    const alias = join(rootOf(dir), 'alias')
    symlinkSync(dir, alias)
    const r = spawnSync(process.execPath, [INTAKE_SCRIPT, 'graph-input', '.', '--fill', 'security', '--provider', 'claude'], { cwd: dir, encoding: 'utf8' })
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.deepEqual([existsSync(join(rootOf(dir), 'bughunt', FILL_ATTEMPTS)), existsSync(join(dir, FILL_ATTEMPTS))], [true, false])
    assert.match(graphInput(alias, '--fill', 'security', '--provider', 'claude').stderr, /security was already started on claude/)
    const elsewhere = join(rootOf(dir), 'copy')
    mkdirSync(elsewhere)
    for (const f of ['intake.json', 'ledger.json']) writeFileSync(join(elsewhere, f), readFileSync(join(dir, f)))
    assert.match(graphInput(elsewhere, '--fill', 'security', '--provider', 'claude').stderr, /is not the hunt's state dir <git common dir>\/bughunt\/pr-7/)
  } finally { rmSync(rootOf(dir), { recursive: true, force: true }) }
})
await test('C1-3 (r2 hunt): a fill result is saved only as its own fill ledger, never as a hunt\'s ledger', () => {
  const d = mkdtempSync(join(realpathSync(tmpdir()), 'fill-save-'))
  writeFileSync(join(d, 'intake.json'), JSON.stringify({ key: 'pr-7', target: { head: HEAD, mergeBase: MB, base: 'main' } }))
  writeFileSync(join(d, 'result.json'), JSON.stringify({ status: 'done', head: HEAD, mergeBase: MB, findings: [], history: [],
    coverage: [row('security', { provider: 'claude' })], routing: { lenses: ['security'], skipped: [], reasons: {} }, fill: { lenses: ['security'], provider: 'claude' } }))
  const save = file => spawnSync(process.execPath, [FINDINGS_SCRIPT, 'save', file, join(d, 'intake.json'), join(d, 'result.json')], { encoding: 'utf8' })
  for (const file of [join(d, 'pr-7', 'ledger.json'), fillLedgerPath(d, MB, 'claude'), fillLedgerPath(d, HEAD, 'codex'), join(d, 'fills', `${HEAD}-claude`, 'x.json')]) {
    const r = save(file)
    assert.match(r.stderr, /a fill result is saved only to fills\/<head>-<provider>\/ledger\.json/, file)
    assert.deepEqual([r.status, existsSync(file)], [1, false], file)
  }
  assert.equal(save(fillLedgerPath(d, HEAD, 'claude')).status, 0)
  rmSync(d, { recursive: true, force: true })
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
  const repo = mkdtempSync(join(realpathSync(tmpdir()), 'hunt-lens-cli-'))
  const git = (...argv) => spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'core.hooksPath=/dev/null', ...argv], { encoding: 'utf8' })
  try {
    git('init', '-q', '-b', 'main'); git('commit', '-q', '--allow-empty', '-m', 'base'); git('switch', '-qc', 'feat')
    writeFileSync(join(repo, 'a.mjs'), 'export const a = 1\n'); git('add', 'a.mjs'); git('commit', '-qm', 'feat')
    writeFileSync(join(repo, 'autobuild.json'), JSON.stringify({ bughuntLensProviders: { security: 'gemini' } }))
    const r = spawnSync(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'bughunt', 'native-cli.mjs'), '--repo', repo, '--base', 'main', '--codex-bin', '/nonexistent'], { encoding: 'utf8' })
    assert.equal(r.status, 12, r.stdout + r.stderr)
    assert.match(r.stderr, /^bughuntLensProviders\.security must be codex or claude$/m)
    assert.equal(existsSync(join(repo, '.git', 'bughunt')), false, 'no intake ran')
  } finally { rmSync(repo, { recursive: true, force: true }) }
})
