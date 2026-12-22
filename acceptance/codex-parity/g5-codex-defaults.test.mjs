// G5.1b (D137, spec/contracts/g5-codex-models.md): autobuild's Codex launch defaults, /build-app's and the hunt's
// Codex defaults and `autobuild init` take their model ids from agent-config.json's codex block; a Claude name a user
// types maps to a fixed Codex role; no code file names a Codex model id. The pins pass before and after the change.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ROOT } from '../native-runtime/nr-02-runtime-support.mjs'

const load = rel => import(pathToFileURL(resolve(ROOT, rel)).href)
const launch = () => load('core/skills/native-runtime/launch-settings.mjs')
const shipped = () => JSON.parse(readFileSync(resolve(ROOT, 'agent-config.json'), 'utf8'))
const tempDir = t => { const d = realpathSync(mkdtempSync(join(tmpdir(), 'g5-codex-defaults-'))); t.after(() => rmSync(d, { recursive: true, force: true })); return d }
// The typed-name table: each Claude family maps to its Codex role (D137), here pinned to the ids shipped since
// D140 (orchestrator and subagents gpt-6.2-sol, advisor gpt-6.3-astra, probe gpt-6-luna). Changing a shipped
// model is a deliberate edit of these pins.
const TYPED = [['opus', 'gpt-6.2-sol'], ['claude-opus-5-5', 'gpt-6.2-sol'], ['OPUS', 'gpt-6.2-sol'], ['Claude-Sonnet-4-5', 'gpt-6.2-sol'],
  ['fable', 'gpt-6.3-astra'], ['sonnet', 'gpt-6.2-sol'], ['claude-sonnet-5-5', 'gpt-6.2-sol'], ['haiku', 'gpt-6-luna'],
  ['claude-haiku-5-5', 'gpt-6-luna'], ['gpt-7', 'gpt-7'], ['openai/gpt-oss-120b', 'openai/gpt-oss-120b'],
  // The old table matched fable only exactly: other spellings passed through, and opusx is not opus.
  ['Fable', 'Fable'], ['fable-5', 'fable-5'], ['opusx', 'opusx'], ['claude-opus', 'gpt-6.2-sol'], ['CLAUDE-HAIKU', 'gpt-6-luna'],
  ['claude', 'claude'], ['anthropic/claude-sonnet-4.6', 'anthropic/claude-sonnet-4.6']]
// Checked against the old function at main on 23 inputs, these included: 0 differences.
const REFUSED = ['claude-mystery', 'claude-fable-5-1', 'claude-']

test('pins: Codex launch defaults, typed Claude names and /build-app\'s projectless config give the shipped role models', async t => {
  const { resolveManagedModels } = await launch()
  const central = shipped()
  assert.deepEqual(resolveManagedModels({ backend: 'codex', central }).values,
    { model: 'gpt-6.2-sol', subagentModel: 'gpt-6.2-sol', probeModel: 'gpt-6-luna' })
  const typed = model => resolveManagedModels({ backend: 'codex', central, overrides: { model } }).values.model
  for (const [name, want] of TYPED) assert.equal(typed(name), want, name)
  for (const name of REFUSED) assert.throws(() => typed(name), /No Codex equivalent/, name)
  const { codexRunConfig } = await load('graphs/build/skills/build-app/driver/codex-session.mjs')
  const c = codexRunConfig(tempDir(t), { sessionTimeoutMs: 3600000, env: {} })
  assert.deepEqual([c.model, c.subagentModel, c.probeModel, c.codex.reasoningEffort], ['gpt-6.2-sol', 'gpt-6.2-sol', 'gpt-6-luna', 'medium'])
})

test('Codex launch defaults come from the codex block, recorded as central', async () => {
  const { resolveManagedModels } = await launch()
  assert.deepEqual(resolveManagedModels({ backend: 'codex', central: shipped() }).sources,
    { model: 'central', subagentModel: 'central', probeModel: 'central' })
  assert.deepEqual(resolveManagedModels({ backend: 'claude', central: shipped() }).sources,
    { model: 'central', subagentModel: 'central', probeModel: 'default' }, 'Claude unchanged')
})

// A central config whose codex block differs in every model.
const testCentral = () => {
  const c = shipped()
  c.codex.orchestrator = { model: 'model-orch' }
  c.codex.advisor.model = 'model-adv'
  c.codex.subagents.model = 'model-sub'
  c.codex.probe = { model: 'model-probe' }
  return c
}

test('it is read: launch defaults and typed names follow the codex block; typed names map to fixed roles, not the claude block', async () => {
  const { resolveManagedModels } = await launch()
  const { codexModel } = await load('core/skills/native-runtime/codex-models.mjs')
  const central = testCentral()
  assert.deepEqual(resolveManagedModels({ backend: 'codex', central }).values, { model: 'model-orch', subagentModel: 'model-sub', probeModel: 'model-probe' })
  // Launch settings hand their own central config to the typed-name mapping.
  assert.deepEqual(resolveManagedModels({ backend: 'codex', central, overrides: { model: 'opus' }, env: { AUTOBUILD_SUBAGENT_MODEL: 'haiku' } }).values,
    { model: 'model-orch', subagentModel: 'model-probe', probeModel: 'model-probe' })
  assert.throws(() => codexModel('opus', 3), /agent config/, 'a map index is refused, not read')
  assert.equal(codexModel('gpt-7', undefined), 'gpt-7')
  for (const [name, want] of [['opus', 'model-orch'], ['claude-opus-5-5', 'model-orch'], ['fable', 'model-adv'], ['sonnet', 'model-sub'],
    ['haiku', 'model-probe'], ['claude-haiku-5-5', 'model-probe'], ['gpt-7', 'gpt-7']]) assert.equal(codexModel(name, central), want, name)
  // Editing the claude block changes nothing on Codex.
  const swapped = testCentral(); swapped.claude.orchestrator.model = 'sonnet'; swapped.claude.subagents.model = 'opus'
  assert.equal(codexModel('opus', swapped), 'model-orch')
  assert.equal(codexModel('sonnet', swapped), 'model-sub')
  assert.throws(() => codexModel('claude-mystery', central), /No Codex equivalent/)
  const { codexProjectlessConfig } = await load('graphs/autobuild/tool/lib/config.mjs')
  central.maxConcurrentSubagents = 5
  const p = codexProjectlessConfig('/inert/repo', {}, central)
  assert.deepEqual([p.backend, p.model, p.subagentModel, p.probeModel, p.maxConcurrentSubagents], ['codex', 'model-orch', 'model-sub', 'model-probe', 5])
})

test('validation: orchestrator and probe are required in the codex block and carry a model only', async () => {
  const { validateAgentConfig } = await load('scripts/agent-config.mjs')
  assert.doesNotThrow(() => validateAgentConfig(shipped()))
  const edit = change => { const c = shipped(); change(c.codex); return () => validateAgentConfig(c) }
  assert.throws(edit(c => { delete c.orchestrator }), /codex/)
  assert.throws(edit(c => { delete c.probe }), /codex/)
  assert.throws(edit(c => { c.orchestrator.effort = 'high' }), /codex\.orchestrator/)
  assert.throws(edit(c => { c.probe.model = '-bad' }), /codex\.probe\.model/)
  for (const name of ['sonnet', 'claude-opus-5-5', 'fable', 'Haiku-x']) assert.throws(edit(c => { c.subagents.model = name }), /not a Claude name/, name)
  assert.doesNotThrow(edit(c => { c.subagents.model = 'anthropic/claude-sonnet-4.6' }), 'a provider-prefixed id is a model id')
  // Hunt F1: a malformed block keeps its descriptive error; the Claude-name check runs on a well-formed block only.
  assert.throws(edit(c => { delete c.agentOverrides }), /codex\.agentOverrides must be an object/)
  assert.throws(edit(c => { c.agentOverrides = null }), /codex\.agentOverrides must be an object/)
  assert.throws(edit(c => { c.agentOverrides.checker = null }), /codex\.agentOverrides\.checker: expected an object/)
})

test('autobuild init --backend codex writes no model ids; the project then takes the codex block', async t => {
  const root = tempDir(t)
  const cli = resolve(ROOT, 'graphs/autobuild/tool/lib/cli.mjs')
  const r = spawnSync(process.execPath, [cli, 'init', '--backend', 'codex'], { cwd: root, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  const file = JSON.parse(readFileSync(join(root, 'autobuild.json'), 'utf8'))
  assert.equal(file.backend, 'codex')
  for (const key of ['model', 'subagentModel', 'probeModel']) assert.equal(Object.hasOwn(file, key), false, key)
  const { loadConfig } = await load('graphs/autobuild/tool/lib/config.mjs')
  const config = loadConfig(root, {})
  assert.deepEqual([config.model, config.subagentModel, config.probeModel], ['gpt-6.2-sol', 'gpt-6.2-sol', 'gpt-6-luna'])
})

test('guard: no code file names a Codex model id; they live in agent-config.json', () => {
  const ids = /gpt-6(?:\.1)?-(?:astra|sol|luna)/
  const hits = []
  const walk = dir => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) {
        if (!['node_modules', 'test', 'tests', 'test-native', 'fixtures'].includes(name)) walk(path)
      } else if (/\.(mjs|js|cjs)$/.test(name) && !/\.test\.mjs$/.test(name) && ids.test(readFileSync(path, 'utf8'))) {
        hits.push(relative(ROOT, path))
      }
    }
  }
  for (const top of ['core', 'graphs', 'scripts']) walk(resolve(ROOT, top))
  assert.deepEqual(hits, [])
  assert.match(readFileSync(resolve(ROOT, 'agent-config.json'), 'utf8'), ids)
})
