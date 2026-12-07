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

test('the launcher refuses the same launch settings through autobuild and through core', () => {
  const merged = project => ({ ...core.MANAGED_LAUNCH_DEFAULTS, maxConcurrentSubagents: central.maxConcurrentSubagents, ...project,
    codex: { ...core.MANAGED_LAUNCH_DEFAULTS.codex, ...(project.codex ?? {}) } })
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
    assert.throws(() => core.resolveManagedLaunch({ merged: merged(project), project, env, central }), message, JSON.stringify(project))
  }
})

test('backend precedence and environment binaries resolve the same way; autobuild keeps its Codex dollar refusal', () => {
  const launch = core.resolveManagedLaunch({ merged: { ...core.MANAGED_LAUNCH_DEFAULTS, maxConcurrentSubagents: 2 },
    project: { backend: 'claude' }, env: { AUTOBUILD_BACKEND: 'codex', AUTOBUILD_CODEX_BIN: '/opt/codex' }, overrides: {}, central })
  assert.equal(launch.backend, 'codex')
  assert.equal(launch.codexBin, '/opt/codex')
  assert.equal(launch.model, core.resolveManagedModels({ backend: 'codex', central }).values.model)
  assert.equal(core.resolveManagedLaunch({ merged: { ...core.MANAGED_LAUNCH_DEFAULTS, maxConcurrentSubagents: 2 }, project: {},
    overrides: { backend: 'claude', defaultBackend: 'codex' }, central }).backend, 'claude')
  const config = autobuild.resolveManagedConfig({ project: { backend: 'codex' }, env: { AUTOBUILD_CODEX_BIN: '/opt/codex' }, central })
  assert.equal(config.codexBin, '/opt/codex')
  assert.deepEqual(config.codexUnenforcedCaps, [])
  assert.throws(() => autobuild.resolveManagedConfig({ project: { backend: 'codex', limits: { totalBudgetUsd: 5 } }, central }), /does not report dollar cost/)
})
