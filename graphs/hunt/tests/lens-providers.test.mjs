// lens-providers.test.mjs — a split hunt's host wiring: the configured lens assignments
// (autobuild.json "bughuntLensProviders") and the line that says which lenses still await
// another provider.
import assert from 'node:assert/strict'
import { test } from '../../../scripts/workflow-harness.mjs'
import { lensAssignments, huntAssignments, awaitingFill } from '../skills/bughunt/lens-providers.mjs'
import { emptyLedger } from '../../../core/skills/findings/findings.mjs'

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
await test('a lens a fill already sent to that provider at this head is not offered again, saved or not', () => {
  const ledger = LEDGER({ coverage: [row('logic'), assigned('security'), assigned('errors')] })
  const gone = 'HUNT: security already went to claude by a fill at this head and is not offered again; it stays not covered: a new hunt is the owner\'s decision'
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
