// lens-providers.test.mjs — a split hunt's host wiring: the configured lens assignments
// (autobuild.json "bughuntLensProviders") and the line that says what each assigned provider still owes.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { test } from '../../../scripts/workflow-harness.mjs'
import { lensAssignments, huntAssignments, awaitingFill, fillLedgerPath } from '../skills/bughunt/lens-providers.mjs'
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
  await test('a fill already started on that provider at this head is never offered again, for any of its lenses', () => {
    const ledger = LEDGER({ coverage: [row('logic'), assigned('security'), assigned('errors')] })
    assert.deepEqual(awaitingFill(ledger, state, [{ head: HEAD, provider: 'claude', lenses: ['security'] }]),
      ['HUNT: security already started on claude by a fill at this head and is not offered again; security,errors stay not covered: a new hunt is the owner\'s decision'])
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
