import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { agentGate, runNativeHunt, runNativeProcess, nativeLeafArgs, schemaProblems, codexOutputSchema, withNativeRepoLock } from '../skills/bughunt/native-runner.mjs';
import { prepareHunt } from '../skills/bughunt/land.mjs';
import { reviewStatus } from '../skills/bughunt/review-status.mjs';
import { DEFAULTS, codexModel } from '../../autobuild/tool/lib/config.mjs';
import { codexRole, readAgentConfig } from '../../../scripts/agent-config.mjs';
import { load as loadFlow, run as runFlow } from '../../../scripts/workflow-harness.mjs';
import { awaitingFill, readFillAttempts } from '../skills/bughunt/lens-providers.mjs';
const tokens = { logic: 'logic-q4m7', contract: 'contract-r8v2', concurrency: 'concurrency-t3x9', security: 'security-w6h1', errors: 'errors-b5n4', regression: 'regression-k2c8' };
function repoFixture() {
  const repo = mkdtempSync(join(tmpdir(), 'native-hunt-test-'));
  const git = (...argv) => { const r = spawnSync('git', ['-C', repo, '-c', 'core.hooksPath=/dev/null', ...argv], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost');
  writeFileSync(join(repo, 'index.mjs'), 'export const add = (a, b) => a + b;\n'); git('add', '.'); git('commit', '-qm', 'base');
  git('switch', '-qc', 'feature/test'); writeFileSync(join(repo, 'index.mjs'), 'export const add = (a, b) => Number(a) + Number(b);\n'); git('add', '.'); git('commit', '-qm', 'feature');
  const prep = prepareHunt({ repo, target: 'feature/test', base: 'main', stamp: 'test' }); assert.ok(prep.stateDir, JSON.stringify(prep));
  const config = { ...structuredClone(DEFAULTS), root: repo, codexBin: 'scripted-codex', backend: 'codex', model: codexModel(DEFAULTS.model), subagentModel: codexModel(DEFAULTS.subagentModel), probeModel: codexModel(DEFAULTS.probeModel) };
  return { repo, prep, config, git, close: () => rmSync(repo, { recursive: true, force: true }) };
}
const sample = schema => schema.type === 'object' ? Object.fromEntries(Object.entries(schema.properties).map(([k, s]) => [k, sample(s)])) : schema.type === 'array' ? [] : schema.enum ? schema.enum[0] : schema.type === 'string' ? '' : schema.type === 'boolean' ? false : 0;
function leaves(mode, calls) {
  return async (bin, argv, opts) => {
    if (bin !== 'scripted-codex') return runNativeProcess(bin, argv, opts);
    calls.push({ argv, cwd: opts.cwd, role: opts.env.PANDASTACK_HUNT_ROLE, prompt: opts.input });
    writeFileSync(opts.logFile + '.stderr', '');
    if (mode === 'usage') { writeFileSync(opts.logFile, JSON.stringify({ type: 'turn.failed', error: { message: 'usage limit reached' } }) + '\n'); return 1; }
    writeFileSync(opts.logFile, JSON.stringify({ type: 'turn.completed', usage: {} }) + '\n');
    const output = argv[argv.indexOf('--output-last-message') + 1];
    if (mode === 'missing') return 0;
    const schema = JSON.parse(readFileSync(argv[argv.indexOf('--output-schema') + 1], 'utf8'));
    let result = sample(schema);
    if (opts.env.PANDASTACK_HUNT_ROLE === 'hunter') {
      const lens = opts.input.match(/Your lens: (\w+)/)[1];
      result = { lens_token: tokens[lens], coverage: [{ area: 'add', status: 'clean', note: 'scripted inspection' }], findings: [] };
    }
    if (mode === 'invalid') result = {};
    writeFileSync(output, JSON.stringify(result));
    return 0;
  };
}
async function runCase(f, mode, calls = [], stopped = () => false) {
  return runNativeHunt({ repo: f.repo, tree: join(f.prep.stateDir, 'tree'), stateDir: f.prep.stateDir, config: f.config, mode: 'discover', stopped, processRunner: leaves(mode, calls) });
}

test('same graph saves a real ledger that the unchanged PR gate accepts', async () => {
  const f = repoFixture();
  try {
    const calls = []; const r = await runCase(f, 'clean', calls);
    assert.equal(r.code, 0); assert.equal(r.ledger.status, 'done');
    const gate = reviewStatus(f.repo, 'HEAD', { base: 'main' });
    assert.equal(gate.hunted, true); assert.equal(gate.disposition, 'pass');
    assert.ok(calls.some(c => c.role === 'impact-mapper')); assert.ok(calls.filter(c => c.role === 'hunter').length >= 2);
    for (const c of calls) { assert.equal(c.argv[c.argv.indexOf('--sandbox') + 1], 'read-only'); assert.equal(c.argv[c.argv.indexOf('--model') + 1], f.config.subagentModel); }
    assert.equal(f.git('status', '--porcelain'), '');
  } finally { f.close(); }
});
for (const mode of ['missing', 'invalid', 'usage']) test(`${mode} leaf output cannot authorize a PR`, async () => {
  const f = repoFixture();
  try { const r = await runCase(f, mode); assert.notEqual(r.code, 0); assert.equal(r.ledger.status, 'escalate'); assert.equal(reviewStatus(f.repo, 'HEAD', { base: 'main' }).hunted, false); }
  finally { f.close(); }
});
test('pre-stopped run invokes no model and cannot finish review', async () => {
  const f = repoFixture();
  try { const calls = []; const r = await runCase(f, 'clean', calls, () => true); assert.equal(r.code, 130); assert.equal(calls.length, 0); assert.equal(reviewStatus(f.repo, 'HEAD', { base: 'main' }).hunted, false); }
  finally { f.close(); }
});
test('schema validator rejects malformed nested output rather than accepting model prose', () => {
  const schema = { type: 'object', properties: { values: { type: 'array', items: { type: 'integer', minimum: 0 } } }, required: ['values'], additionalProperties: false };
  assert.deepEqual(schemaProblems({ values: [0, 1] }, schema), []);
  for (const value of [null, {}, { values: ['1'] }, { values: [-1] }, { values: [], extra: true }]) assert.ok(schemaProblems(value, schema).length);
});
test('writing leaves get workspace-write and correct model, never full access', () => {
  const config = { model: 'gpt-6-astra', subagentModel: 'gpt-6.1-sol', probeModel: 'gpt-6-luna', codex: { reasoningEffort: 'medium' } };
  const args = nativeLeafArgs(config, { agentType: 'repairer', model: 'sonnet', effort: 'high' }, { schema: '/tmp/s', output: '/tmp/o' });
  assert.equal(args[args.indexOf('--sandbox') + 1], 'workspace-write'); assert.ok(!args.includes('--dangerously-bypass-approvals-and-sandbox'));
  const referee = nativeLeafArgs(config, { agentType: 'advisor', model: 'fable', effort: 'high' }, { schema: '/tmp/s', output: '/tmp/o' });
  assert.equal(referee[referee.indexOf('--model') + 1], codexRole(readAgentConfig(), 'advisor').model);
});

for (const stop of [false, true]) test(`process ${stop ? 'stop' : 'timeout'} terminates a live leaf`, async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'native-hunt-process-'));
  try {
    const start = Date.now();
    const code = await runNativeProcess(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { cwd, env: process.env, logFile: join(cwd, 'leaf.log'), timeoutMs: 200, stopped: () => stop && Date.now() - start > 100 });
    assert.equal(code, stop ? 130 : 124);
    assert.ok(Date.now() - start < 3000);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('ledger remains incomplete during host recheck and when report write fails', async () => {
  const f = repoFixture();
  try {
    mkdirSync(join(f.prep.stateDir, 'report.md'));
    let observed = false;
    const base = leaves('clean', []);
    const runner = async (bin, argv, opts) => {
      if (argv.includes('recheck')) { observed = true; assert.equal(reviewStatus(f.repo, 'HEAD', { base: 'main' }).hunted, false); }
      return base(bin, argv, opts);
    };
    const r = await runNativeHunt({ repo: f.repo, tree: join(f.prep.stateDir, 'tree'), stateDir: f.prep.stateDir, config: f.config, mode: 'discover', processRunner: runner });
    assert.equal(observed, true); assert.equal(r.code, 12); assert.equal(r.ledger.status, 'escalate');
    assert.equal(reviewStatus(f.repo, 'HEAD', { base: 'main' }).hunted, false);
  } finally { f.close(); }
});
test('an owned state lock refuses concurrent execution without touching the ledger', async () => {
  const f = repoFixture();
  try {
    mkdirSync(join(f.prep.stateDir, 'native.lock'));
    const calls = []; const r = await runCase(f, 'clean', calls);
    assert.equal(r.code, 12); assert.equal(r.ledger, null); assert.equal(calls.length, 0);
  } finally { f.close(); }
});

test('Codex output closes nested objects without mutating the shared schema', () => {
  const source = { type: 'object', required: ['rows'], properties: { rows: { type: 'array', items: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } } } } };
  const original = JSON.stringify(source);
  const strict = codexOutputSchema(source);
  assert.equal(strict.additionalProperties, false);
  assert.equal(strict.properties.rows.items.additionalProperties, false);
  assert.deepEqual(strict.required, ['rows']);
  assert.equal(JSON.stringify(source), original);
  assert.throws(() => codexOutputSchema({ type: 'object', properties: { optional: { type: 'string' } }, required: [] }), /optional fields/);
  assert.throws(() => codexOutputSchema({ type: 'object', properties: {}, required: ['unknown'] }), /required/);
});
test('stop arriving after successful recheck still cannot publish a covering ledger', async () => {
  const f = repoFixture();
  try {
    let stopped = false;
    const base = leaves('clean', []);
    const runner = async (bin, argv, opts) => {
      const code = await base(bin, argv, opts);
      if (argv.includes('recheck')) stopped = true;
      return code;
    };
    const r = await runNativeHunt({ repo: f.repo, tree: join(f.prep.stateDir, 'tree'), stateDir: f.prep.stateDir, config: f.config, mode: 'discover', stopped: () => stopped, processRunner: runner });
    assert.equal(r.code, 130); assert.equal(r.ledger.status, 'escalate');
    assert.equal(reviewStatus(f.repo, 'HEAD', { base: 'main' }).hunted, false);
  } finally { f.close(); }
});

test('shared repository lock protects preparation and permits only its owner token', async () => {
  const f = repoFixture();
  try {
    const before = f.git('rev-parse', 'HEAD');
    await withNativeRepoLock(f.repo, async lockToken => {
      await assert.rejects(withNativeRepoLock(f.repo, async () => { throw new Error('must not prepare'); }), { code: 'HUNT_LOCKED' });
      const refused = await runCase(f, 'clean');
      assert.equal(refused.code, 12);
      const accepted = await runNativeHunt({ repo: f.repo, tree: join(f.prep.stateDir, 'tree'), stateDir: f.prep.stateDir, config: f.config, mode: 'discover', lockToken, processRunner: leaves('clean', []) });
      assert.equal(accepted.code, 0);
    });
    assert.equal(f.git('rev-parse', 'HEAD'), before);
  } finally { f.close(); }
});

test('legacy target lock refuses before a preparation callback can alter retained repairs', async () => {
  const f = repoFixture();
  try {
    mkdirSync(join(f.prep.stateDir, 'native.lock'));
    const sentinel = join(f.prep.fixDir, 'retained-repair.txt'); writeFileSync(sentinel, 'keep');
    let prepared = false;
    await assert.rejects(withNativeRepoLock(f.repo, async () => { prepared = true; }), /Existing hunt lock/);
    assert.equal(prepared, false); assert.equal(readFileSync(sentinel, 'utf8'), 'keep');
  } finally { f.close(); }
});

test('shared leaf gate bounds concurrent work and releases permits after failures', async () => {
  for (const limit of [1, 2, 4]) {
    const gate = agentGate(limit);
    let active = 0, peak = 0;
    const results = await Promise.allSettled(Array.from({ length: 9 }, (_, i) => gate(async () => {
      active++; peak = Math.max(peak, active);
      try { await new Promise(resolve => setTimeout(resolve, 5)); if (i === 2) throw new Error('leaf failed'); return i; }
      finally { active--; }
    })));
    assert.equal(peak, limit);
    assert.equal(active, 0);
    assert.equal(results.filter(r => r.status === 'rejected').length, 1);
    assert.equal(await gate(async () => 'next run'), 'next run');
  }
  for (const value of [0, -1, 1.5, '2', null]) assert.throws(() => agentGate(value), /positive safe integer/);
});

test('native hunt honors a one-worker cap across the actual graph fan-out', async () => {
  const f = repoFixture();
  try {
    f.config.maxConcurrentSubagents = 1;
    const base = leaves('clean', []);
    let active = 0, peak = 0;
    const processRunner = async (bin, argv, opts) => {
      if (!opts.env.PANDASTACK_HUNT_ROLE) return base(bin, argv, opts);
      active++; peak = Math.max(peak, active);
      try { await new Promise(resolve => setTimeout(resolve, 5)); return await base(bin, argv, opts); }
      finally { active--; }
    };
    const result = await runNativeHunt({ repo: f.repo, tree: join(f.prep.stateDir, 'tree'), stateDir: f.prep.stateDir, config: f.config, mode: 'discover', processRunner });
    assert.equal(result.code, 0);
    assert.equal(peak, 1);
  } finally { f.close(); }
});

test('Claude role customization does not change native Codex role models or effort', () => {
  const config = { model: 'gpt-6-astra', subagentModel: 'gpt-6.1-sol', codex: { reasoningEffort: 'medium' } };
  for (const agentType of ['advisor', 'hunter']) {
    const args = nativeLeafArgs(config, { agentType, model: 'claude-custom', effort: 'max' }, { schema: '/tmp/s', output: '/tmp/o' });
    assert.equal(args[args.indexOf('--model') + 1], agentType === 'advisor' ? codexRole(readAgentConfig(), 'advisor').model : config.subagentModel);
    assert.ok(args.includes('model_reasoning_effort="medium"'));
  }
});

// Security routed by the impact map; the security hunter is scripted to answer `security`.
function securityRouted(security) {
  const base = leaves('clean', []);
  const seen = { hunters: [], activeAtSecurity: null, active: 0 };
  const processRunner = async (bin, argv, opts) => {
    const role = opts.env?.PANDASTACK_HUNT_ROLE;
    if (bin !== 'scripted-codex') return base(bin, argv, opts);
    if (role === 'impact-mapper') {
      writeFileSync(opts.logFile + '.stderr', '');
      writeFileSync(opts.logFile, JSON.stringify({ type: 'turn.completed', usage: {} }) + '\n');
      const output = argv[argv.indexOf('--output-last-message') + 1];
      const schema = JSON.parse(readFileSync(argv[argv.indexOf('--output-schema') + 1], 'utf8'));
      writeFileSync(output, JSON.stringify({ ...sample(schema), lenses: [{ lens: 'security', relevant: true, why: 'scripted', focus: [] }] }));
      return 0;
    }
    if (role !== 'hunter') return base(bin, argv, opts);
    const lens = opts.input.match(/Your lens: (\w+)/)[1];
    seen.hunters.push(lens);
    seen.active++;
    if (lens === 'security') seen.activeAtSecurity = seen.active;
    try {
      await new Promise(resolve => setTimeout(resolve, 5));
      if (lens === 'security' && security === 'refuse') {
        writeFileSync(opts.logFile + '.stderr', '');
        writeFileSync(opts.logFile, JSON.stringify({ type: 'turn.failed', error: { message: 'This content was flagged for possible cybersecurity risk.' } }) + '\n');
        return 1;
      }
      return await base(bin, argv, opts);
    } finally { seen.active--; }
  };
  return { seen, processRunner };
}

test('Codex hunts the security lens alone first; a refusal is recorded and the other hunters still run', async () => {
  const f = repoFixture();
  try {
    f.config.maxConcurrentSubagents = 4;
    const { seen, processRunner } = securityRouted('refuse');
    const r = await runNativeHunt({ repo: f.repo, tree: join(f.prep.stateDir, 'tree'), stateDir: f.prep.stateDir, config: f.config, mode: 'discover', processRunner });
    assert.equal(r.outcome?.kind, 'provider_refusal');
    assert.equal(r.code, 12);
    assert.equal(seen.hunters[0], 'security');
    assert.deepEqual([...seen.hunters].sort(), ['contract', 'logic', 'regression', 'security'], 'each lens is sent once; the declined one is never sent again');
    assert.equal(r.ledger.coverage.find(c => c.lens === 'security').status, 'not_covered');
    assert.equal(seen.activeAtSecurity, 1);
    assert.equal(reviewStatus(f.repo, 'HEAD', { base: 'main' }).hunted, false);
  } finally { f.close(); }
});

test('Codex hunts the security lens alone first, then the other lenses together, and finishes', async () => {
  const f = repoFixture();
  try {
    f.config.maxConcurrentSubagents = 4;
    const { seen, processRunner } = securityRouted('answer');
    const r = await runNativeHunt({ repo: f.repo, tree: join(f.prep.stateDir, 'tree'), stateDir: f.prep.stateDir, config: f.config, mode: 'discover', processRunner });
    assert.equal(r.code, 0);
    assert.equal(seen.hunters[0], 'security');
    assert.equal(seen.activeAtSecurity, 1);
    assert.ok(seen.hunters.length >= 3, JSON.stringify(seen.hunters));
    assert.deepEqual(r.ledger.routing.lenses, ['logic', 'regression', 'security', 'contract']);
    assert.equal(reviewStatus(f.repo, 'HEAD', { base: 'main' }).disposition, 'pass');
  } finally { f.close(); }
});

test('a lens assigned to Claude by configuration is never dispatched on Codex and keeps the hunt from passing', async () => {
  const f = repoFixture();
  try {
    const { seen, processRunner } = securityRouted('refuse');
    const r = await runNativeHunt({ repo: f.repo, tree: join(f.prep.stateDir, 'tree'), stateDir: f.prep.stateDir, config: f.config, mode: 'discover', processRunner, elsewhere: { security: 'claude' } });
    assert.equal(r.code, 0);
    assert.equal(r.outcome, undefined, 'no provider refusal: Codex never saw the security lens');
    assert.equal(seen.hunters.includes('security'), false);
    const security = r.ledger.coverage.find(c => c.lens === 'security');
    assert.deepEqual([security.status, security.assignedTo, security.provider], ['not_covered', 'claude', undefined]);
    assert.ok(r.ledger.coverage.filter(c => c.lens !== 'security').every(c => c.provider === 'codex'));
    const gate = reviewStatus(f.repo, 'HEAD', { base: 'main' });
    assert.deepEqual([gate.hunted, gate.disposition, gate.because], [true, 'manual_review',
      ['security not covered (assigned to claude)', 'security assigned to claude: no fill at this head']]);
  } finally { f.close(); }
});

// The split hunt end to end, through the commands SKILL.md section 5 names: the Codex runner with security assigned to
// Claude, a re-intake of the same branch at the saved merge-base, graph-input --fill, run-script.mjs, the shared graph
// with a scripted Claude hunter in the fill's own state dir, findings.mjs save and evidence.mjs recheck there.
// review-status reads both ledgers; neither is rewritten.
test('a split hunt: Codex leaves security assigned, the Claude fill saves its own ledger, and the gate reads pass', async () => {
  const f = repoFixture();
  const HUNT = join(import.meta.dirname, '..', 'skills', 'bughunt');
  const CORE = join(import.meta.dirname, '..', '..', '..', 'core', 'skills');
  const node = (...argv) => spawnSync(process.execPath, argv, { cwd: f.repo, encoding: 'utf8' });
  try {
    const { processRunner } = securityRouted('answer');
    const codex = await runNativeHunt({ repo: f.repo, tree: join(f.prep.stateDir, 'tree'), stateDir: f.prep.stateDir, config: f.config, mode: 'discover', processRunner, elsewhere: { security: 'claude' } });
    assert.equal(codex.code, 0);
    const ledgerFile = join(f.prep.stateDir, 'ledger.json');
    const saved = readFileSync(ledgerFile, 'utf8');
    const { key, target } = JSON.parse(saved);
    assert.match(awaitingFill(codex.ledger, f.prep.stateDir)[0], new RegExp(`^HUNT: awaiting security on claude .*key=${key} .*/bughunt --fill security --base ${target.mergeBase}$`));
    assert.equal(reviewStatus(f.repo, 'HEAD', { base: 'main' }).disposition, 'manual_review');

    const intake = node(join(HUNT, 'intake.mjs'), f.repo, '--branch', 'feature/test', '--base', target.mergeBase);
    assert.match(intake.stdout, new RegExp(`^INTAKE: OK key=${key} `, 'm'), intake.stdout + intake.stderr);
    assert.equal(intake.stdout.split('\n')[0].trim(), join(f.prep.stateDir, 'intake.json'), 'the fill intakes into the hunt it fills');
    const input = node(join(HUNT, 'intake.mjs'), 'graph-input', f.prep.stateDir, '--fill', 'security', '--provider', 'claude');
    assert.match(input.stdout, /^GRAPH INPUT: OK /m, input.stdout + input.stderr);
    const F = /^FILL STATE: (.+)$/m.exec(input.stdout)[1];

    const hunters = [];
    const hunter = (prompt, opts) => { hunters.push(opts.label); return { lens_token: tokens.security, coverage: [{ area: 'add', status: 'clean', note: 'scripted' }], findings: [] }; };
    const runJs = join(F, 'run.js');
    const script = node(join(CORE, 'workflow-state', 'run-script.mjs'), 'INJECTED_INPUT', join(F, 'input.json'), join(import.meta.dirname, '..', 'workflows', 'bughunt-flow.js'), runJs);
    assert.match(script.stdout, /^run-script: wrote /, script.stdout + script.stderr);
    const args = { repo: f.repo, tree: join(f.prep.stateDir, 'tree'), configDir: '/nonexistent', stateDir: F, mode: 'discover' };
    const { result } = await runFlow(loadFlow(runJs).fn, { hunter: [hunter] }, args);
    assert.deepEqual(hunters, ['hunt: security']);
    writeFileSync(join(F, 'result.json'), JSON.stringify(result));
    const save = node(join(CORE, 'findings', 'findings.mjs'), 'save', join(F, 'ledger.json'), join(F, 'intake.json'), join(F, 'result.json'), '--repo', join(f.prep.stateDir, 'tree'));
    assert.match(save.stdout, /^FINDINGS: SAVED 0 finding\(s\), disposition pass$/m, save.stdout + save.stderr);
    assert.match(node(join(HUNT, 'evidence.mjs'), 'recheck', F).stdout, /^RECHECK: PASS/m);

    assert.equal(readFileSync(ledgerFile, 'utf8'), saved, 'the Codex leg\'s ledger is never rewritten');
    const gate = reviewStatus(f.repo, 'HEAD', { base: 'main' });
    assert.deepEqual([gate.hunted, gate.disposition, gate.fills], [true, 'pass', [`${key}/fills/${target.head}-claude/ledger.json`]]);
    const again = node(join(HUNT, 'intake.mjs'), 'graph-input', f.prep.stateDir, '--fill', 'security', '--provider', 'claude');
    assert.match(again.stderr, /a fill on claude is already saved for this head/, 'a filled lens is never filled again');

    // A Codex rerun at the same head and merge-base assigns security again; the saved fill still covers it, and the
    // lens is never offered to Claude again.
    const rerun = await runNativeHunt({ repo: f.repo, tree: join(f.prep.stateDir, 'tree'), stateDir: f.prep.stateDir, config: f.config, mode: 'discover', processRunner, elsewhere: { security: 'claude' } });
    assert.equal(rerun.ledger.coverage.find(c => c.lens === 'security').assignedTo, 'claude');
    assert.match(awaitingFill(rerun.ledger, f.prep.stateDir, readFillAttempts(f.prep.stateDir))[0], /^HUNT: security on claude: its fill is saved/);
    assert.equal(reviewStatus(f.repo, 'HEAD', { base: 'main' }).disposition, 'pass');
  } finally { f.close(); }
});
