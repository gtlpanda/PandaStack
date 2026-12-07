// G4 step 2 (D131): a native leaf its provider stopped (usage limit, login, billing) reaches the graph as
// "LEAF_FAILED (<code>)", and every graph's nodeFailure says what to do. Every other leaf code stays in the
// checkpoint row only, as CP-02g decided.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ROOT, PATHS, fixture, checkpointPort } from '../native-runtime/nr-02-runtime-support.mjs'

const failingWith = code => ({
  async runLeaf(req) { return { outcome: 'failed', code, usage: null, receipt: { ...req.selection, invocationId: `fake-${req.callId}` } } },
})
const HINTS = {
  USAGE_LIMIT: ' (a provider usage limit: start a new run once it resets; resuming this one replays the failure)',
  AUTH: ' (the provider login failed: log in again, then start a new run)',
  BILLING: ' (a provider billing or credit problem: a person has to resolve it before a new run)',
}
const load = rel => import(pathToFileURL(resolve(ROOT, rel)))
const repair = (f, invocationId) => f.runtime.run('harness-repair', { repo: '/inert/project' }, { invocationId })

test('harness-repair escalates naming the availability code and what to do; every other code stays unnamed', async t => {
  for (const [code, hint] of Object.entries(HINTS)) {
    const result = await repair(await fixture(t, { provider: failingWith(code) }), `g4-${code}`)
    assert.equal(result.status, 'escalate')
    assert.deepEqual(result.history.map(h => h.error), [`Native runtime: LEAF_FAILED (${code}).`])
    assert.equal(result.reason, `checker failed: Native runtime: LEAF_FAILED (${code}).${hint}`)
  }
  // Every other code a Codex leaf, the graph host or an operator can settle.
  const { CODEX_PROVIDER_CODES } = await load('core/skills/native-runtime/codex-provider.mjs')
  const others = [...Object.keys(CODEX_PROVIDER_CODES), 'PROMPT_TOO_LARGE', 'OPERATOR_ABANDONED'].filter(code => !(code in HINTS))
  assert.ok(others.includes('PROVIDER_REFUSAL') && others.includes('NO_OUTPUT') && others.length >= 10, others.join())
  for (const code of others) {
    const result = await repair(await fixture(t, { provider: failingWith(code) }), `g4-${code}`)
    assert.equal(result.status, 'escalate', code)
    assert.deepEqual(result.history.map(h => h.error), ['Native runtime: LEAF_FAILED.'], code)
    assert.equal(result.reason, 'checker failed: Native runtime: LEAF_FAILED.', code)
    assert.ok(!JSON.stringify(result).includes(code), `${code} leaked into the result`)
  }
})

test('resuming the same invocation replays the stored failure without calling the provider (why the hint says new run)', async t => {
  const checkpoints = checkpointPort()
  const first = await repair(await fixture(t, { checkpoints, provider: failingWith('USAGE_LIMIT') }), 'g4-replay')
  let called = 0
  const after = { async runLeaf() { called += 1; throw new Error('the provider was called on replay') } }
  const second = await repair(await fixture(t, { checkpoints, provider: after }), 'g4-replay')
  assert.equal(called, 0)
  assert.deepEqual(second, first)
  assert.match(second.reason, /LEAF_FAILED \(USAGE_LIMIT\)\. \(a provider usage limit: start a new run/)
})

test('the named codes are the Codex launcher\'s availability codes', async () => {
  const { CODEX_EXEC_CODES } = await load('core/skills/native-runtime/codex-exec.mjs')
  for (const code of Object.keys(HINTS)) assert.equal(CODEX_EXEC_CODES[code], code)
})

// nodeFailure from each graph's own source, with its two free names supplied.
const nodeFailureOf = path => {
  const source = readFileSync(resolve(ROOT, path), 'utf8')
  const start = source.indexOf('function nodeFailure(')
  const end = source.indexOf('\n}\n', start) + 3
  assert.ok(start >= 0 && end > start, `${path} has no nodeFailure`)
  return lastNodeError => new Function('NODES', 'lastNodeError', `${source.slice(start, end)}; return nodeFailure`)(
    { check: { agentType: 'checker' } }, lastNodeError)('check', 'in round 1')
}

test('every graph\'s nodeFailure gives the same hint, and only for the exact runtime wording', () => {
  for (const path of Object.values(PATHS)) {
    const failure = nodeFailureOf(path)
    for (const [code, hint] of Object.entries(HINTS)) {
      assert.equal(failure(`Native runtime: LEAF_FAILED (${code}).`), `checker failed in round 1: Native runtime: LEAF_FAILED (${code}).${hint}`, path)
    }
    // Lookalikes get no provider hint.
    for (const text of ['Native runtime: LEAF_FAILED.', 'Native runtime: LEAF_FAILED (USAGE_LIMITS).', 'agent said USAGE_LIMIT', 'LEAF_FAILED(AUTH)',
      'x Native runtime: LEAF_FAILED (AUTH). y', 'Native runtime: LEAF_FAILED (BILLING)', 'LEAF_FAILED (USAGE_LIMIT).']) {
      assert.equal(failure(text), `checker failed in round 1: ${text}`, `${path}: ${text}`)
    }
    // The install hint is unchanged. (No message can carry both: the provider pattern is the runtime's whole message.)
    assert.match(failure('agent type checker not found'), /\(run install\.sh;/)
    assert.equal(failure(null), 'checker returned no result in round 1 (skipped, or failed after retries)')
  }
})
