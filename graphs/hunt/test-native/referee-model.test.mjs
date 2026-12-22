// The native hunt's referee is the advisor role. On Codex it runs the codex block's advisor model, as every
// other native graph's advisor leaf does through codexRole (D140). It used to read config.model, which is the
// orchestrator's model: correct only while the orchestrator and advisor shared a model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { nativeLeafArgs } from '../skills/bughunt/native-runner.mjs';
import { codexProjectlessConfig } from '../../autobuild/tool/lib/config.mjs';
import { readAgentConfig, codexRole } from '../../../scripts/agent-config.mjs';
import { resolveSettings } from '../../../core/skills/native-runtime/launch-settings.mjs';

const PATHS = { schema: '/tmp/schema.json', output: '/tmp/out.json' };
const modelOf = args => args[args.indexOf('--model') + 1];
const central = readAgentConfig();
const ADVISOR = codexRole(central, 'advisor').model;

test('the shipped config keeps the advisor apart from the orchestrator, so these checks can tell them apart', () => {
  assert.notEqual(ADVISOR, central.codex.orchestrator.model);
});

test('the referee of a projectless Codex hunt runs the codex advisor model', () => {
  const repo = mkdtempSync(join(tmpdir(), 'referee-model-'));
  try {
    const config = codexProjectlessConfig(repo, {}, central);
    assert.equal(modelOf(nativeLeafArgs(config, { agentType: 'advisor', model: 'fable' }, PATHS)), ADVISOR);
    assert.equal(modelOf(nativeLeafArgs(config, { agentType: 'hunter', model: 'opus' }, PATHS)), config.subagentModel);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('an orchestrator or subagent override never moves the referee off the advisor model', () => {
  const config = { model: 'orchestrator-override', subagentModel: 'subagent-override', codex: { reasoningEffort: 'medium' } };
  assert.equal(modelOf(nativeLeafArgs(config, { agentType: 'advisor', model: 'fable' }, PATHS)), ADVISOR);
  assert.equal(modelOf(nativeLeafArgs(config, { agentType: 'skeptic', model: 'opus' }, PATHS)), 'subagent-override');
});

test('Codex settings report the advisor model the referee runs, whatever overrides the orchestrator', () => {
  for (const input of [{}, { project: { model: 'opus' } }, { env: { AUTOBUILD_MODEL: 'haiku' } }, { overrides: { model: 'sonnet' } }]) {
    const { values, sources } = resolveSettings({ central, backend: 'codex', ...input });
    assert.equal(values.advisorModel, ADVISOR, JSON.stringify(input));
    assert.equal(sources.advisorModel, 'central', JSON.stringify(input));
  }
});
