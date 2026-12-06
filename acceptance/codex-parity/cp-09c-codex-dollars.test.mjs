// CP-09c acceptance (spec/contracts/codex-parity-cp-09.md): Codex reports tokens, not dollars, so a Codex
// run never prints an estimated dollar total (completion-matrix regression `codex-unknown-dollar-total`),
// and Claude-only caps that a project or env configures are named at launch as not enforced (D128 decision 4).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = process.env.PANDASTACK_CANDIDATE_ROOT || fileURLToPath(new URL('../../', import.meta.url))
const { project, run, KIT } = await import(pathToFileURL(resolve(ROOT, 'graphs/autobuild/tool/test-fixtures/project.mjs')))
const { countCodexTokens, codexSpend } = await import(pathToFileURL(resolve(ROOT, 'graphs/autobuild/tool/lib/loop.mjs')))
// The developer's shell must not set a cap or the backend for these runs: an empty value is ignored.
const CLEAN = Object.fromEntries(['MAX_TURNS', 'AUTOBUILD_MAX_TURNS', 'MAX_BUDGET_USD', 'AUTOBUILD_MAX_BUDGET_USD',
  'TOTAL_BUDGET_USD', 'AUTOBUILD_TOTAL_BUDGET_USD', 'AUTOBUILD_BACKEND'].map(name => [name, '']))
const CODEX = { ...CLEAN, AUTOBUILD_BACKEND: 'codex', AUTOBUILD_CODEX_BIN: join(KIT, 'test-fixtures', 'fake-codex.mjs'), AUTOBUILD_CLAUDE_BIN: '/no/claude' }

function configure(root, patch) {
  const file = join(root, 'autobuild.json')
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), ...patch }))
  execFileSync('git', ['-C', root, 'commit', '-qam', 'config'])
}

test('a Codex run that reaches maxIterations reports unknown dollars and the tokens it saw, never $0.00', () => {
  // Two sessions that do no work: each reports 10 input and 5 output tokens (fake codex).
  const got = run(project(['F-1'], { maxIterations: 2, noProgressLimit: 9 }), [{ ok: true }, { ok: true }], CODEX)
  assert.equal(got.code, 7, got.out)
  assert.doesNotMatch(got.loopLog, /estimated total \$/)
  assert.match(got.loopLog, /maxIterations=2 reached \(Codex: dollars unknown; tokens from 2 of 2 builder sessions: input 20, output 10\)/)
})

test('a Codex session with no usage record leaves its tokens unknown instead of counting them as zero', () => {
  const got = run(project(['F-1'], { maxIterations: 2, noProgressLimit: 9 }), [{ noResult: true }, { ok: true }], CODEX)
  assert.equal(got.code, 7, got.out)
  assert.match(got.loopLog, /\(Codex: dollars unknown; tokens from 1 of 2 builder sessions: input 10, output 5\)/)
  const none = run(project(['F-1'], { maxIterations: 1, noProgressLimit: 9 }), [{ noResult: true }], CODEX)
  assert.match(none.loopLog, /\(Codex: dollars unknown; no builder session reported tokens\)/)
})

test('the Claude total is unchanged: an estimated dollar total', () => {
  // The fake claude reports $0.01 per session, so a summed total is $0.02, not $0.00.
  const got = run(project(['F-1'], { maxIterations: 2, noProgressLimit: 9 }), [{ ok: true }, { ok: true }], CLEAN)
  assert.equal(got.code, 7, got.out)
  assert.match(got.loopLog, /maxIterations=2 reached \(estimated total \$0\.02\)/)
})

test('Claude-only caps a Codex project configures are named once at launch as not enforced', () => {
  const root = project(['F-1'], { maxBudgetUsd: 15, bughuntBudgetUsd: 20, reviewMaxTurns: 40 })
  const got = run(root, [{ build: 'F-1' }], { ...CODEX, MAX_TURNS: '50' })
  assert.equal(got.code, 0, got.out)
  const notices = got.loopLog.split('\n').filter(line => line.includes('Not enforced on Codex'))
  assert.equal(notices.length, 1, got.loopLog)
  assert.match(notices[0], /Not enforced on Codex: maxBudgetUsd=15 \(autobuild\.json\), maxTurns=50 \(MAX_TURNS\), bughuntBudgetUsd=20 \(autobuild\.json\), reviewMaxTurns=40 \(autobuild\.json\)\./)
})

test('no notice when nothing is configured, and none on Claude', () => {
  const plain = run(project(['F-1']), [{ build: 'F-1' }], CODEX)
  assert.equal(plain.code, 0, plain.out)
  assert.doesNotMatch(plain.loopLog, /Not enforced on Codex/)
  const claude = run(project(['F-1'], { maxBudgetUsd: 15 }), [{ build: 'F-1' }], CLEAN)
  assert.equal(claude.code, 0, claude.out)
  assert.doesNotMatch(claude.loopLog, /Not enforced on Codex/)
})

test('a token count that is absent, null, a string or negative stays unknown, never zero', () => {
  const tokens = { sessions: 0, reported: 0, input: 0, output: 0 }
  for (const usage of [undefined, {}, { input_tokens: null, output_tokens: null }, { input_tokens: '7', output_tokens: '3' },
    { input_tokens: -1, output_tokens: 2 }, { input_tokens: 4 }, { input_tokens: true, output_tokens: 1 }]) countCodexTokens(tokens, usage === undefined ? null : { usage })
  assert.deepEqual(tokens, { sessions: 7, reported: 0, input: 0, output: 0 })
  assert.equal(codexSpend(tokens), 'Codex: dollars unknown; no builder session reported tokens')
  countCodexTokens(tokens, { usage: { input_tokens: 0, output_tokens: 0 } })
  assert.equal(codexSpend(tokens), 'Codex: dollars unknown; tokens from 1 of 8 builder sessions: input 0, output 0')
})

test('an env cap that is not a number is named as written', () => {
  const got = run(project(['F-1']), [{ build: 'F-1' }], { ...CODEX, MAX_TURNS: 'abc' })
  assert.match(got.loopLog, /Not enforced on Codex: maxTurns=abc \(MAX_TURNS\)\./)
})

test('totalBudgetUsd on Codex is still refused before any session', () => {
  const root = project(['F-1'])
  configure(root, { limits: { totalBudgetUsd: 10 } })
  const got = run(root, [{ build: 'F-1' }], CODEX)
  assert.notEqual(got.code, 0)
  assert.equal(got.calls.length, 0, 'no Codex session starts')
  assert.match(got.out, /does not report dollar cost/)
})

test('a fresh Codex init writes no Claude-only cap, so a new Codex project gets no launch notice; Claude init keeps them', async () => {
  const { mkdtempSync, realpathSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { spawnSync } = await import('node:child_process')
  const { loadConfig } = await import(pathToFileURL(resolve(ROOT, 'graphs/autobuild/tool/lib/config.mjs')))
  const { CLAUDE_ONLY_CONTROLS } = await import(pathToFileURL(resolve(ROOT, 'core/skills/native-runtime/claude-only-controls.mjs')))
  const cli = resolve(ROOT, 'graphs/autobuild/tool/lib/cli.mjs')
  const fresh = backend => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), `cp09c-init-${backend}-`))
    const got = spawnSync(process.execPath, [cli, 'init', '--backend', backend], { cwd: root, encoding: 'utf8' })
    assert.equal(got.status, 0, got.stderr)
    return root
  }
  const codex = fresh('codex')
  const limits = JSON.parse(readFileSync(join(codex, 'autobuild.json'), 'utf8')).limits
  assert.deepEqual(CLAUDE_ONLY_CONTROLS.filter(key => key in limits), [])
  assert.equal(limits.maxIterations, 40, 'the caps Codex does enforce stay')
  assert.deepEqual(loadConfig(codex, CLEAN).codexUnenforcedCaps, [])
  const claude = JSON.parse(readFileSync(join(fresh('claude'), 'autobuild.json'), 'utf8')).limits
  assert.deepEqual([claude.maxTurns, claude.maxBudgetUsd], [200, 50])
})
