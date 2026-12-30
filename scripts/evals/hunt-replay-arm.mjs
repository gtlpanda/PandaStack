// Replay one saved finding with one PandaStack version. That version's own hunt runs, with every step before the
// reproducer answered from the saved record, so only the reproducer reaches a model.
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isolation } from '../../graphs/hunt/skills/bughunt/evidence.mjs'
import { runNativeProcess } from '../../graphs/hunt/skills/bughunt/native-runner.mjs'
import { copyHunted, copyVersion, REPLAY_BASE, REPLAY_BRANCH, saveFiles } from './hunt-replay-copy.mjs'
import { letSignalsIn } from './hunt-replay-pair.mjs'
import { declinedHistory, SIDES } from './hunt-replay-plan.mjs'
import { opensFile } from './hunt-replay-providers.mjs'

const HUNT = 'graphs/hunt/skills/bughunt'
// Never a real program: a model step that escapes the seam below fails instead of being sent.
const MODEL_STEP = 'hunt-replay-model-step'
const SETTLED = ['REPRODUCED', 'PREEXISTING']
// What evidence.mjs says when this host could not run the test: a tool is not installed or does not start, the commit could
// not be exported, the run could not be isolated or ended before it began (no receipt), or the disk is full. Any other error, EACCES too, is one the step's own test can cause, and counts against it.
const HOST_ERROR = [
  /^the test could not run at the (?:head|merge-base): (?:.* is not installed\b|reading \w+ failed: |checking out \w+ failed: |the runner could not start |spawnSync |Evidence capture receipt is unavailable$)/,
  /^the (?:run|recheck) failed: (?:Required non-root execution isolation is unavailable$|spawnSync |E(?:AGAIN|DQUOT|IO|MFILE|NFILE|NOMEM|NOSPC|ROFS)\b)/,
]
const KEPT = ['repro', 'evidence', 'ledger.json', 'report.md']
const after = (argv, flag) => argv[argv.indexOf(flag) + 1]

// The settings a version would really send, read from its own arguments.
function checkSettings(argv, { model, effort }, side) {
  const wanted = `model_reasoning_effort=${JSON.stringify(effort)}`
  if (!argv.includes('--model') || after(argv, '--model') !== model || !argv.includes(wanted)) {
    throw new Error(`The ${side} version does not send model ${model} with effort ${effort}; nothing more is sent`)
  }
}

function huntConfig(defaults, root, { model, effort }) {
  return { ...structuredClone(defaults), root, backend: 'codex', codexBin: MODEL_STEP, maxConcurrentSubagents: 1,
    model, subagentModel: model, probeModel: model, codex: { ...defaults.codex, reasoningEffort: effort } }
}

/** Copies and loads both versions, and refuses before any step when either would not use the planned settings. */
export async function loadVersions({ versions, options }, work) {
  const loaded = {}
  for (const side of SIDES) {
    const dir = join(work, side)
    copyVersion(versions[side], dir)
    const load = path => import(pathToFileURL(join(dir, path)).href)
    const { runNativeHunt, nativeLeafArgs } = await load(`${HUNT}/native-runner.mjs`)
    const { DEFAULTS } = await load('graphs/autobuild/tool/lib/config.mjs')
    if (![runNativeHunt, nativeLeafArgs].every(fn => typeof fn === 'function')) {
      throw new Error(`The ${side} version has no native hunt runner to replay`)
    }
    const settings = options.arms[side]
    checkSettings(nativeLeafArgs(huntConfig(DEFAULTS, dir, settings), { agentType: 'reproducer', label: 'reproduce: F1' },
      { schema: 'schema', output: 'output' }), settings, side)
    loaded[side] = { dir, runNativeHunt, defaults: DEFAULTS }
  }
  return loaded
}

const blank = schema => schema.type === 'object'
  ? Object.fromEntries(Object.entries(schema.properties).map(([key, value]) => [key, blank(value)]))
  : schema.type === 'array' ? [] : schema.enum ? schema.enum[0] : { string: '', boolean: false }[schema.type] ?? 0

// The saved finding as its hunter would report it, and the skeptic's saved reason for confirming it.
function scriptedAnswer(role, lens, schema, { finding }, { dir, reportingLens }) {
  const answer = blank(schema)
  // Intake routes no lens for a change to documents only: the impact map did.
  if (role === 'impact-mapper') return { ...answer, lenses: [{ ...blank(schema.properties.lenses.items), lens: reportingLens, relevant: true }] }
  if (role === 'hunter') {
    const fields = Object.keys(schema.properties.findings.items.properties)
    const report = { ...Object.fromEntries(fields.map(key => [key, finding[key]])), confidence: 90 }
    const reference = readFileSync(join(dir, 'core/skills/bug-lenses/lenses', `${lens}.md`), 'utf8')
    // One lens reports it, so there is one finding and one step.
    return { ...answer, lens_token: /^lens-token: (\S+)$/m.exec(reference)?.[1], coverage: [{ area: 'replay', status: 'clean', note: 'scripted' }],
      findings: lens === reportingLens ? [report] : [] }
  }
  if (role === 'skeptic') {
    // A later recheck that failed also ends in `confirmed`, but gives no reason for the bug.
    const confirmed = [...(finding.history ?? [])].reverse()
      .find(({ to, why }) => to === 'confirmed' && !why.startsWith('evidence recheck: '))?.why ?? 'as the claim states'
    return { ...answer, verdict: 'confirmed', introduced_by_change: 'yes', severity: finding.severity,
      execution_path: confirmed.replace(/^skeptic: /, '') }
  }
  throw new Error(`A replay has no saved answer for ${role}`)
}

function prepareHunted(version, item, workspace) {
  copyHunted(item.repo, item.target, workspace)
  const { stdout, stderr } = spawnSync(process.execPath, [join(version.dir, HUNT, 'intake.mjs'), workspace,
    '--branch', REPLAY_BRANCH, '--base', REPLAY_BASE], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
  if (!/^INTAKE: OK/m.test(stdout ?? '')) throw new Error(`Hunt intake failed: ${(stdout || stderr || '').trim()}`)
  const stateDir = dirname(stdout.split('\n')[0])
  // Logic hunts every code change. A change to tests only is hunted by another lens. The step is not told which one.
  const { routed } = JSON.parse(readFileSync(join(stateDir, 'intake.json'), 'utf8')).lenses
  return { stateDir, reportingLens: routed.includes('logic') ? 'logic' : routed[0] ?? 'logic' }
}

/** Whether the finding is settled, or null when this host could not tell. A test that ended badly or in time out does not settle it. */
export function settledBy({ verdict, reason } = {}) {
  if (!isolation().pidns || !verdict || (verdict === 'ERROR' && HOST_ERROR.some(error => error.test(reason)))) return null
  return SETTLED.includes(verdict)
}

/** The `run` of runReplayPairs: one version of one item, through `provider`. */
export async function replayArm(item, side, { version, settings, provider, target, sources, workspace, logs, stopped, admit, retract, decline, leaveOut }) {
  const lines = [], unsaved = []
  // The logs are for people. One that cannot be saved, because the disk is full for example, changes no answer.
  const save = async (name, copy) => { try { await copy() } catch (error) { unsaved.push(`${name}: ${error.message}`) } }
  let answer = null, arm, mismatch, stateDir, reportingLens
  const processRunner = async (bin, argv, options) => {
    if (bin !== MODEL_STEP) return runNativeProcess(bin, argv, options)
    const role = options.env.PANDASTACK_HUNT_ROLE
    if (role !== 'reproducer') {
      const schema = JSON.parse(readFileSync(after(argv, '--output-schema'), 'utf8'))
      const lens = options.env.PANDASTACK_HUNT_LABEL.replace('hunt: ', '')
      const scripted = scriptedAnswer(role, lens, schema, item, { dir: version.dir, reportingLens })
      writeFileSync(after(argv, '--output-last-message'), JSON.stringify(scripted))
      writeFileSync(options.logFile, `${JSON.stringify({ type: 'turn.completed', usage: {} })}\n`)
      writeFileSync(`${options.logFile}.stderr`, '')
      return 0
    }
    try { checkSettings(argv, settings, side) } catch (error) { mismatch = error.message; throw error }
    // Read again: another hunt may have been declined since the plan was made.
    const declined = declinedHistory(item.repo, item.key, item.target)
    if (declined) throw new Error(declined)
    await letSignalsIn()
    admit()
    await letSignalsIn()
    if (stopped()) { retract(); throw new Error('stopped before the step was sent') }
    const sent = await provider.send(argv, options, sources)
    answer = provider.read(sent)
    if (answer.outcome === 'declined') decline()
    if (answer.outcome === 'unwritten') leaveOut(answer.unwritten)
    await save('step.jsonl', () => copyFileSync(sent.log, join(logs, 'step.jsonl')))
    await save('step.stderr', () => copyFileSync(`${sent.log}.stderr`, join(logs, 'step.stderr')))
    return sent.exit
  }
  try {
    ({ stateDir, reportingLens } = prepareHunted(version, item, workspace))
    // A version may also throw, which does not undo what the provider answered.
    const { code, ledger, failure } = await version.runNativeHunt({ repo: workspace, tree: join(stateDir, 'tree'), stateDir, mode: 'discover',
      config: huntConfig(version.defaults, workspace, settings), stopped, processRunner, log: line => lines.push(line),
      // Ask for the test on every host. Where it cannot be run, evidence.mjs still refuses and the result is unknown.
      isolationProbe: () => ({ pidns: true }) }).catch(error => ({ failure: error.message }))
    const artifact = ledger?.findings?.[0]?.reproduction_artifact ?? {}
    const suffix = target?.startsWith('opened:') ? target.slice('opened:'.length) : null
    arm = { finished: answer?.outcome === 'finished' && code === 0, answered: ['finished', 'ended'].includes(answer?.outcome),
      endRun: mismatch ?? answer?.reason, settled: settledBy(artifact), verdict: artifact.verdict ?? null,
      commands: answer?.commands.length ?? null, tokens: answer?.tokens ?? null,
      opened: answer && suffix ? answer.commands.some(command => opensFile(command, suffix)) : null,
      ...(code === 0 ? {} : { error: failure ?? ledger?.reason ?? lines.at(-1) }) }
  } finally {
    await save('hunt.log', () => writeFileSync(join(logs, 'hunt.log'), lines.map(line => `${line}\n`).join('')))
    for (const name of stateDir ? KEPT.filter(name => existsSync(join(stateDir, name))) : []) {
      await save(name, () => saveFiles(join(stateDir, name), join(logs, name)))
    }
  }
  return unsaved.length ? { ...arm, unsaved } : arm
}
