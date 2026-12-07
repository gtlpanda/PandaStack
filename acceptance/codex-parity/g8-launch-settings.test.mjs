// G8 (docs/roadmap/harness-gap-analysis.md): the managed-launch part of the configuration lives in core
// (core/skills/native-runtime/launch-settings.mjs). autobuild's resolveManagedConfig delegates to it and adds
// its own gate, CI and evidence checks; the Codex install finder moved to core beside it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = process.env.PANDASTACK_CANDIDATE_ROOT || fileURLToPath(new URL('../../', import.meta.url))
const load = rel => import(pathToFileURL(resolve(ROOT, rel)))
const core = await load('core/skills/native-runtime/launch-settings.mjs')
const autobuild = await load('graphs/autobuild/tool/lib/config.mjs')
const { readAgentConfig } = await load('scripts/agent-config.mjs')
const central = readAgentConfig()

test('one copy: autobuild re-exports core\'s model precedence and Codex install finder', async () => {
  assert.equal(autobuild.resolveManagedModels, core.resolveManagedModels)
  const installs = await load('core/skills/native-runtime/codex-installs.mjs')
  const kept = await load('graphs/autobuild/tool/lib/codex-installs.mjs')
  for (const name of ['assessInstalls', 'checkCodexLaunch', 'compareVersions', 'findInstalls', 'packageVersion']) assert.equal(kept[name], installs[name], name)
  // Only core spells out the launch checks.
  const defines = /function resolveManagedModels\b|managed provider binary|sessionTimeoutMinutes must be positive|reasoningEffort must be a lowercase word/
  const found = []
  const walk = d => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      if (['node_modules', '.git', 'test', 'tests', 'test-native', 'test-fixtures', 'fixtures'].includes(entry.name)) continue
      const path = join(d, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (/\.(mjs|cjs|js)$/.test(entry.name) && defines.test(readFileSync(path, 'utf8'))) found.push(relative(ROOT, path))
    }
  }
  for (const top of ['core', 'graphs', 'scripts']) walk(join(ROOT, top))
  assert.deepEqual(found.sort(), ['core/skills/native-runtime/launch-settings.mjs'])
})

test('autobuild\'s defaults are core\'s launch defaults, and its codex object is its own copy', () => {
  const d = core.MANAGED_LAUNCH_DEFAULTS
  for (const key of ['backend', 'claudeBin', 'codexBin', 'probeModel']) assert.equal(autobuild.DEFAULTS[key], d[key], key)
  assert.deepEqual(autobuild.DEFAULTS.codex, { ...d.codex })
  assert.notEqual(autobuild.DEFAULTS.codex, d.codex)
  assert.ok(Object.isFrozen(d) && Object.isFrozen(d.codex))
})

// Core's launch part, the way core's resolveSettings calls it.
const coreLaunch = ({ project = {}, env = {}, overrides = {} }) =>
  core.resolveManagedLaunch({ merged: core.mergeLaunchSettings(project, central), project, env, overrides, central })
const LAUNCH_KEYS = ['backend', 'model', 'subagentModel', 'probeModel', 'claudeBin', 'codexBin']
const pick = config => Object.fromEntries(LAUNCH_KEYS.map(key => [key, config[key]]))

test('the launcher refuses the same launch settings through autobuild and through core', () => {
  const cases = [
    [{ project: { backend: 'gemini' } }, /backend must be "claude" or "codex"/],
    [{ project: {}, env: { AUTOBUILD_BACKEND: 'x' } }, /backend must be "claude" or "codex"/],
    [{ project: { model: '-bad' } }, /model must be a nonempty model identifier/],
    [{ project: { claudeBin: ' ' } }, /Invalid managed provider binary/],
    [{ project: { backend: 'codex' }, env: { AUTOBUILD_CODEX_BIN: 'co\ndex' } }, /Invalid managed provider binary/],
    [{ project: { backend: 'codex', codex: { sessionTimeoutMinutes: 0 } } }, /sessionTimeoutMinutes must be positive/],
    [{ project: { backend: 'codex', codex: { reasoningEffort: 'High' } } }, /reasoningEffort must be a lowercase word/],
    [{ project: { maxConcurrentSubagents: 0 } }, /maxConcurrentSubagents/],
  ]
  for (const [{ project, env = {} }, message] of cases) {
    assert.throws(() => autobuild.resolveManagedConfig({ project, env, central }), message, JSON.stringify(project))
    assert.throws(() => coreLaunch({ project, env }), message, JSON.stringify(project))
  }
})

test('valid configurations resolve to the same launch values through autobuild and core, precedence included', () => {
  const cases = [
    { project: {} },
    { project: { backend: 'codex', model: 'sonnet', probeModel: 'haiku' } },
    { project: { backend: 'claude', claudeBin: '/opt/claude' }, env: { AUTOBUILD_BACKEND: 'codex', AUTOBUILD_CODEX_BIN: '/opt/codex' } },
    { project: { backend: 'codex' }, env: { AUTOBUILD_BACKEND: 'codex', AUTOBUILD_MODEL: 'opus' }, overrides: { backend: 'claude' } },
    { project: {}, overrides: { defaultBackend: 'codex' } },
    { project: { backend: 'claude' }, overrides: { defaultBackend: 'codex' } },
    { project: {}, env: { AUTOBUILD_CLAUDE_BIN: '', AUTOBUILD_BACKEND: '' } },
  ]
  for (const input of cases) {
    const viaCore = coreLaunch(input)
    assert.deepEqual(pick(autobuild.resolveManagedConfig({ ...input, central })), viaCore, JSON.stringify(input))
  }
  // The precedence itself: --backend > AUTOBUILD_BACKEND > project > the host app > the default.
  const backend = input => coreLaunch(input).backend
  assert.equal(backend({ project: { backend: 'codex' }, env: { AUTOBUILD_BACKEND: 'codex' }, overrides: { backend: 'claude' } }), 'claude')
  assert.equal(backend({ project: { backend: 'claude' }, env: { AUTOBUILD_BACKEND: 'codex' } }), 'codex')
  assert.equal(backend({ project: { backend: 'claude' }, overrides: { defaultBackend: 'codex' } }), 'claude')
  assert.equal(backend({ project: {}, overrides: { defaultBackend: 'codex' } }), 'codex')
  assert.equal(backend({ project: {} }), 'claude')
  assert.equal(coreLaunch({ project: { backend: 'codex' }, env: { AUTOBUILD_CODEX_BIN: '/opt/codex' } }).codexBin, '/opt/codex')
})

test('autobuild keeps its Codex dollar refusal, after core\'s launch checks', () => {
  assert.deepEqual(autobuild.resolveManagedConfig({ project: { backend: 'codex' }, central }).codexUnenforcedCaps, [])
  assert.throws(() => autobuild.resolveManagedConfig({ project: { backend: 'codex', limits: { totalBudgetUsd: 5 } }, central }), /does not report dollar cost/)
  // Declared ordering change (D130): with both errors, core's concurrency check now reports first.
  assert.throws(() => autobuild.resolveManagedConfig({ project: { backend: 'codex', maxConcurrentSubagents: 0, limits: { totalBudgetUsd: 5 } }, central }),
    /maxConcurrentSubagents must be a positive safe integer/)
})

test('core settings check launch settings only; autobuild\'s doctor still refuses everything its launcher does', async () => {
  const { inspectDoctor } = await load('graphs/autobuild/tool/lib/doctor.mjs')
  const { mkdtempSync, realpathSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const configuration = async project => {
    const repo = mkdtempSync(join(realpathSync(tmpdir()), 'g8-doctor-'))
    try {
      writeFileSync(join(repo, 'autobuild.json'), JSON.stringify(project))
      return (await inspectDoctor({ repo, backend: 'codex', env: {} })).checks.find(c => c.id === 'configuration').status
    } finally { rmSync(repo, { recursive: true, force: true }) }
  }
  // An autobuild-only setting (gate scheduling): settings resolve, the doctor fails the configuration.
  const gateOnly = { gateOrder: 'sometimes' }
  assert.equal(core.resolveSettings({ backend: 'codex', central, project: gateOnly }).values.effort, 'medium')
  assert.equal(await configuration(gateOnly), 'fail')
  // A launch setting: both refuse it.
  const launch = { codex: { sessionTimeoutMinutes: 0 } }
  assert.throws(() => core.resolveSettings({ backend: 'codex', central, project: launch }), /sessionTimeoutMinutes must be positive/)
  assert.equal(await configuration(launch), 'fail')
  assert.equal(await configuration({}), 'pass')
})

test('run-records keeps only records: it imports only itself and scripts/, and the catalog has no undeclared edge', async () => {
  const dir = join(ROOT, 'core/skills/run-records')
  const outside = []
  for (const file of readdirSync(dir).filter(name => name.endsWith('.mjs'))) {
    for (const [, spec] of readFileSync(join(dir, file), 'utf8').matchAll(/(?:from\s+|import\(\s*)['"](\.[^'"]+)['"]/g)) {
      const target = relative(ROOT, resolve(dir, spec))
      if (!target.startsWith('core/skills/run-records/') && !target.startsWith('scripts/')) outside.push(`${file} -> ${spec}`)
    }
  }
  assert.deepEqual(outside, [])
  const { checkCatalogDrift } = await load('core/skills/native-runtime/catalog.mjs')
  assert.deepEqual(checkCatalogDrift({ installationRoot: ROOT }), { ok: true, problems: [] })
})
