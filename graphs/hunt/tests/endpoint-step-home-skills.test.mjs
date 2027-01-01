// endpoint-step-home-skills.test.mjs - Codex puts the skills it finds under $HOME/.agents/skills in the model's context
// (docs/evidence/codex-live-2026-11-23.md, 4a), so a named endpoint's step finds none of the user's, or the notice says they are sent.
// A whole hunt through runNativeHunt of a copied tree whose agent-config.json defines the endpoint; no model is called.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from '../../../scripts/workflow-harness.mjs'
import { LOCAL_URL, endpointTree, providerOverrides } from '../../../tests/endpoint-support.mjs'
import { DEFAULTS, codexModel } from '../../autobuild/tool/lib/config.mjs'

const WORK = realpathSync(mkdtempSync(join(tmpdir(), 'endpoint-home-skills-')))
process.on('exit', () => rmSync(WORK, { recursive: true, force: true }))
const TREE = endpointTree(WORK), SKILL = join(TREE, 'graphs/hunt/skills/bughunt')
const { runNativeHunt, runNativeProcess } = await import(pathToFileURL(join(SKILL, 'native-runner.mjs')))
const { resolveRunEndpoint } = await import(pathToFileURL(join(TREE, 'core/skills/native-runtime/run-endpoint.mjs')))

const TOKENS = { logic: 'logic-q4m7', contract: 'contract-r8v2', concurrency: 'concurrency-t3x9', security: 'security-w6h1', errors: 'errors-b5n4', regression: 'regression-k2c8' }
const BUG = { file_path: 'index.mjs', line_range: [1, 1], bug_category: 'logic', severity: 'MEDIUM', confidence: 90,
  title: 'add turns null into zero', description: 'Number(null) is 0.', failure_scenario: { trigger: 'add(null, 1)', path: 'Number(a)', observable: 'returns 1' },
  expected_behavior: 'reject null', actual_behavior: 'returns 1', evidence: [{ file: 'index.mjs', line: 1, quote: 'Number(a)' }] }
const sample = s => s.type === 'object' ? Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, sample(v)]))
  : s.type === 'array' ? [] : s.enum ? s.enum[0] : s.type === 'string' ? '' : s.type === 'boolean' ? false : 0

// The person who runs the hunt, with one private skill where Codex looks for skills.
const USER_HOME = join(WORK, 'home')
mkdirSync(join(USER_HOME, '.agents/skills/client-x'), { recursive: true })
writeFileSync(join(USER_HOME, '.agents/skills/client-x/SKILL.md'), '---\nname: client-x\ndescription: How we deploy for Client X.\n---\n')

// The skills a Codex started with `env` finds for its user. Without HOME it would ask the system for the user's home, so that is no way out.
const userSkills = env => [join(env.HOME || USER_HOME, '.agents/skills'), ...(env.CODEX_HOME ? [join(env.CODEX_HOME, 'skills')] : [])]
  .flatMap(dir => existsSync(dir) ? readdirSync(dir).filter(name => existsSync(join(dir, name, 'SKILL.md'))) : [])

function repository() {
  const repo = join(WORK, 'repo')
  const git = (...argv) => {
    const r = spawnSync('git', ['-C', repo, '-c', 'core.hooksPath=/dev/null', ...argv], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
  }
  const commit = (text, message) => { writeFileSync(join(repo, 'index.mjs'), text); git('add', '.'); git('commit', '-qm', message) }
  mkdirSync(repo)
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost')
  commit('export const add = (a, b) => a + b;\n', 'base')
  git('switch', '-qc', 'feature/test')
  commit('export const add = (a, b) => Number(a) + Number(b);\n', 'feature')
  return repo
}

// One hunt as native-cli.mjs starts it, with a scripted Codex. `steps` holds each step's role and arguments, and the user's skills it could find.
async function hunt(repo) {
  const prepared = spawnSync(process.execPath, [join(SKILL, 'intake.mjs'), repo, '--base', 'main'], { encoding: 'utf8' })
  assert.match(prepared.stdout, /^INTAKE: OK/m, prepared.stdout + prepared.stderr)
  const stateDir = dirname(prepared.stdout.split('\n')[0].trim()), steps = [], logs = []
  const processRunner = async (bin, argv, opts) => {
    if (bin !== 'scripted-codex') return runNativeProcess(bin, argv, opts)
    const label = opts.env.PANDASTACK_HUNT_LABEL, role = opts.env.PANDASTACK_HUNT_ROLE, at = name => argv[argv.indexOf(name) + 1]
    steps.push({ role, argv, skills: userSkills(opts.env) })
    writeFileSync(`${opts.logFile}.stderr`, '')
    const result = sample(JSON.parse(readFileSync(at('--output-schema'), 'utf8')))
    if (role === 'hunter') {
      const lens = label.replace('hunt: ', '')
      Object.assign(result, { lens_token: TOKENS[lens], coverage: [{ area: 'add', status: 'clean', note: 'scripted' }], findings: lens === 'logic' ? [BUG] : [] })
    }
    if (role === 'skeptic') Object.assign(result, { verdict: 'confirmed', introduced_by_change: 'yes', execution_path: 'add(null, 1)', severity: 'MEDIUM' })
    writeFileSync(at('--output-last-message'), JSON.stringify(result))
    writeFileSync(opts.logFile, JSON.stringify({ type: 'turn.completed', usage: {} }) + '\n')
    return 0
  }
  const config = { ...structuredClone(DEFAULTS), root: repo, codexBin: 'scripted-codex', backend: 'codex', maxConcurrentSubagents: 4,
    model: codexModel(DEFAULTS.model), subagentModel: codexModel(DEFAULTS.subagentModel), probeModel: codexModel(DEFAULTS.probeModel) }
  await runNativeHunt({ repo, tree: join(stateDir, 'tree'), stateDir, config, mode: 'discover', reproduceOn: resolveRunEndpoint('local'),
    processRunner, log: line => logs.push(String(line)), isolationProbe: () => ({ pidns: true }) })
  return { steps, logs }
}

await test('the endpoint\'s step finds none of the skills in the user\'s home, or the notice says that they are sent', async () => {
  const before = process.env.HOME
  process.env.HOME = USER_HOME
  try {
    const { steps, logs } = await hunt(repository()), out = logs.join('\n')
    const there = steps.filter(step => step.role === 'reproducer')
    assert.equal(there.length, 1, out)
    assert.deepEqual(providerOverrides(there[0].argv), ['model_provider="pandastack-local"'], 'the step runs on the endpoint')
    const notice = logs.find(line => line.includes(LOCAL_URL))
    assert.ok(notice, `no notice names the endpoint's address:\n${out}`)
    const disclosed = /\bskills?\b/i.test(notice)
    assert.deepEqual(disclosed ? [] : there[0].skills, [],
      `BUGHUNT-F9 Codex on the endpoint finds the user's own skills (${there[0].skills.join(', ')}) and the notice does not say that they are sent:\n${notice}`)
  } finally { if (before === undefined) delete process.env.HOME; else process.env.HOME = before }
})
