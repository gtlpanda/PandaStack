#!/usr/bin/env node
// audit-stage.mjs - the session's side of one Workflow stage of a security-audit run: `plan` writes the stage's input and a
// runnable copy of the workflow, `apply` checks what the workflow returned and saves it. The workflow
// (workflows/security-audit-flow.js) has no filesystem, so everything that reads or writes a run file happens here.
//
//   node audit-stage.mjs plan  <run dir>
//   node audit-stage.mjs apply <run dir> <returned.json>     returned.json: what the Workflow tool returned, as JSON, or the Workflow task's own output file
//
// Both run only when `audit-run.mjs next` names a Workflow stage (recon, hunt, critic, mint, consolidate, validate, verify), so a stage cannot be
// planned or applied out of order. A command's last line is "AUDIT: OK <cmd> ..." (exit 0) or "AUDIT: FAIL <reason>" (exit 1); bad usage is
// on stderr, exit 2.
//
// recon is two Workflow runs, because the file:line references the researchers return must be checked against tree/ before the
// synthesizer sees them, and the workflow cannot read tree/. `plan` picks the part from what is on disk: no recon-facts.json is
// the facts part (four researchers); with it, the synthesize part (one synthesizer reads the checked facts). `next` says `recon`
// both times. `apply` of the synthesize part writes recon.json, which `audit-ledger.mjs seed` takes, and saves the step.
//
// hunt, critic and mint are one Workflow run each. hunt writes hunter-results.json, which `audit-ledger.mjs merge-wave` takes; critic writes
// critic.json; mint writes mint.json, and critic.json and mint.json are what `audit-ledger.mjs apply-critic` takes. Each saves its step.
// consolidate (audit-verdicts.mjs) groups the candidates of one root cause and rewrites candidates.json and the ledger only for a grouping that
// covers every fingerprint exactly once. validate is Phase 3: one verifier per candidate, in rounds (a retry, or a batch the script cannot hold, is
// another round), decisions.json holding where each candidate stands; the step is saved, and the ledger written, when none is pending. verify is Phase 5
// (audit-verify.mjs), in rounds the same way, and ends the run: complete only if complete-check passes.
//
// A stage lives in stages/<NN>-<name>/: input.json and run.js (plan), result.json (apply, written last, so a stage without one
// is planned and not applied). Every effect of apply is idempotent and the step is saved last, so a crash leaves the step behind its
// effects, never ahead: applying the same result again finishes the stage, and changes nothing if it had finished.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LEDGER_FAILED, REASONS, RUNNERS, Usage, advanceState, appendEvent, formatNext, loadRun, markIncomplete, nextStep, readJson, recordSpend, reconGate, refuse, waveAllowance, writeJson } from './audit-run.mjs'
import { waveBeforeCritic, applyCriticProblems, criticTransitionContext, criticBudgetExhausted, criticResultProblems, deferHunting, seedProblems, stopHunting } from './audit-ledger.mjs'
import { RECON_IDS, checkFacts } from './audit-facts.mjs'
import { companions, ordinary, parts, resolve as resolveBlock } from './blocks.mjs'
import { CLIP, architectureOf, baseInput, blockText, clipText, clipValue, profileName, profilePart } from './audit-inputs.mjs'
import { applyConsolidate, applyValidate, closeConsolidation, consolidateInput, validateInput } from './audit-verdicts.mjs'
import { applyVerify, verifyInput } from './audit-verify.mjs'
import { PROVIDER_DECLINED, STEPS, endWithout, isDeclined, leaveOut } from './declined-steps.mjs'
import { CRITIC_MANIFEST_FILE, CRITIC_SECTION, criticStageInput, criticStageScript, planCriticManifest } from './critic-stage.mjs'

// Found from the real file, so the install symlink (~/.claude/skills/security-audit) does not matter, as in upstream.mjs.
const REPO_ROOT = join(dirname(realpathSync(fileURLToPath(import.meta.url))), '..', '..', '..', '..')
export const WORKFLOW_FILE = join(REPO_ROOT, 'graphs', 'security-audit', 'workflows', 'security-audit-flow.js')
export const RUN_SCRIPT = join(REPO_ROOT, 'core', 'skills', 'workflow-state', 'run-script.mjs')
export const SEAM = 'INJECTED_INPUT'
// MEASURED (retro entry 38, headless claude 2.1.319): the Workflow tool refuses a script file over 524,288 bytes ("exceeds 524288
// bytes") and ran one of 478,136. A run script over this is refused here, with room to spare, never handed to the tool.
export const MAX_SCRIPT_BYTES = 500_000
// A synthesizer result seed would refuse is sent back once with the reasons (plan section 4.2: "bounded feedback retry"); a second refusal
// ends the run. The reason string is PandaStack's own (the plan, 4.3), not one of upstream's five.
export const MAX_SYNTH_ATTEMPTS = 2
export const STAGE_TOO_LARGE = 'stage_input_too_large'   // PandaStack's own reason: a wave stage whose input will not fit one run script ends the run
const WAVE_STAGES = ['hunt', 'critic', 'mint']          // the stages that size is a reason to end the run for: they can neither be split nor skipped
const SEED_FEEDBACK = 'seed-feedback.json'
const MINT_FEEDBACK = 'mint-feedback.json'   // the same for a minter result apply-critic would refuse, kept per wave
const MAX_DROPPED_LISTED = 200
const isObj = v => typeof v === 'object' && v !== null && !Array.isArray(v)
const isText = v => typeof v === 'string' && v.trim() !== ''
const show = v => String(JSON.stringify(v)).slice(0, 80)

// ---------- stage directories ----------
const STAGE_NAME = /^([0-9]{2,})-([a-z0-9-]+)$/
const stagesDir = runDir => join(runDir, 'stages')

export function listStages(runDir) {
  const dir = stagesDir(runDir)
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true })
    .filter(e => e.isDirectory() && STAGE_NAME.test(e.name))
    .map(e => ({ name: e.name, seq: Number(STAGE_NAME.exec(e.name)[1]), label: STAGE_NAME.exec(e.name)[2], dir: join(dir, e.name), done: existsSync(join(dir, e.name, 'result.json')) }))
    .sort((a, b) => a.seq - b.seq)
}

// The newest stage, reused when it is this one and was never applied (a plan that ran twice); otherwise the next number.
function openStage(runDir, label) {
  const last = listStages(runDir).at(-1)
  if (last && !last.done && last.label === label) return last
  const name = `${String((last?.seq ?? 0) + 1).padStart(2, '0')}-${label}`
  const dir = join(stagesDir(runDir), name)
  mkdirSync(dir, { recursive: true })
  return { name, label, dir, done: false }
}

// ---------- plan ----------
const ARCH_SUMMARY = 'RECONNAISSANCE.md#Architecture summary and companion selection'
const LEDGER_SPEC = 'RECONNAISSANCE.md#Deterministic coverage ledger'
const RANKING = 'HUNTING.md#Phase 2: Run coverage-led hunting waves'

// What the synthesizer needs from the earlier runs, and no more: counts and, for each incompatible one, why. Bounded, since the reasons
// quote files that are not this run's.
function priorSummary(runDir) {
  const listed = readJson(join(runDir, 'prior-runs.json')) ?? []
  const runs = Array.isArray(listed) ? listed.filter(isObj) : []
  return {
    found: runs.length, compatible: runs.filter(r => r.compatible === true).length,
    incompatible: runs.filter(r => r.compatible !== true).slice(0, 5).map(r => ({ run_id: String(r.run_id).slice(0, 80), why: String(Array.isArray(r.reasons) ? r.reasons[0] : '').slice(0, 200) })),
  }
}

function readFacts(runDir) {
  const file = readJson(join(runDir, 'recon-facts.json'))
  const ok = isObj(file) && Array.isArray(file.facts) && file.facts.length === RECON_IDS.length && RECON_IDS.every((id, i) => isObj(file.facts[i]) && file.facts[i].agent === id && Array.isArray(file.facts[i].items) && Array.isArray(file.facts[i].limits))
  if (!ok) refuse('recon-facts.json is not what apply wrote (one {agent, items, limits} per researcher, in order); delete it to run the facts part again')
  return file.facts
}

// Every refused attempt recorded in `file`: { stage, scope?, problems } entries, one per stage (applying a stage again replaces its own entry, so it
// counts once). A mint attempt carries its scope, the wave and the kind of critic it follows ("1:post-wave"), so a later wave, and the final-clean
// critic's minter of the same wave, start with none.
function readAttempts(runDir, file) {
  const parsed = readJson(join(runDir, file))
  if (parsed === undefined) return []
  const ok = isObj(parsed) && Array.isArray(parsed.attempts) && parsed.attempts.every(a => isObj(a) && typeof a.stage === 'string' && (a.scope === undefined || typeof a.scope === 'string') && Array.isArray(a.problems) && a.problems.every(x => typeof x === 'string'))
  if (!ok) refuse(`${file} is not what apply wrote ({attempts: [{stage, scope?, problems: [text]}]}); delete it to forget the refused attempts`)
  return parsed.attempts
}
// What the next plan sends back to the agent: the last refused attempt (of this scope), or nothing.
function feedbackFor(runDir, file, scope) {
  const mine = readAttempts(runDir, file).filter(a => a.scope === scope)
  return mine.length ? { feedback: { attempt: mine.length, of: MAX_SYNTH_ATTEMPTS, problems: mine.at(-1).problems } } : {}
}

const notResearched = why => `This area was not researched: ${why}.`   // the limit the synthesizer is told of a researcher the run goes without

// What a researcher answered in an earlier round of this run that was refused because another one failed, by area: the newest answer with a fact that holds, because without one the area is as
// good as not answered. Asked only where a decline is known, so nothing else depends on what those rounds saved.
function earlierAnswers(runDir) {
  const answers = new Map(), arrays = f => isObj(f) && RECON_IDS.includes(f.agent) && Array.isArray(f.items) && Array.isArray(f.limits)
  for (const st of listStages(runDir).filter(x => x.done && x.label === 'recon-facts')) {
    const saved = readJson(join(st.dir, 'result.json'))?.results?.facts
    const round = new Map((Array.isArray(saved) ? saved : []).filter(arrays).map(f => [f.agent, f]))
    const { facts } = checkFacts(join(runDir, 'tree'), RECON_IDS.map(id => round.get(id) ?? { agent: id, items: [], limits: [] }))
    for (const f of facts) if (f.items.length) answers.set(f.agent, round.get(f.agent))
  }
  return answers
}

// The stage input for one part of recon: plain data, the text upstream's own files hold (blocks.mjs slices it, nothing here retypes it).
export function reconInput(runDir, meta, part) {
  const base = { stage: 'recon', part, tree: join(runDir, 'tree'), maxParallel: meta.limits.max_parallel, execution: { capability: meta.execution_capability, blockers: meta.execution_blockers } }
  const p = parts()
  if (part === 'facts') {
    // None of the declined is asked; one that has answered here already is no gap, and the applier puts its answer back.
    const declined = RECON_IDS.filter(id => isDeclined(runDir, STEPS.recon(id))), answered = declined.length ? earlierAnswers(runDir) : new Map()
    const why = declined.length ? leaveOut(runDir, declined.filter(id => !answered.has(id)).map(STEPS.recon)) : null
    return { ...base, ...(declined.length && { skip: Object.fromEntries(declined.map(id => [id, notResearched(why)])) }), parts: Object.fromEntries(RECON_IDS.map(id => [`recon${id}`, p[`recon${id}`].text])) }
  }
  return {
    ...base, profile: meta.profile, scope_paths: meta.scope_paths, prior: priorSummary(runDir), facts: readFacts(runDir), ...feedbackFor(runDir, SEED_FEEDBACK, undefined),
    parts: {
      ranking: resolveBlock(RANKING).text, architectureSummary: resolveBlock(ARCH_SUMMARY).text, ledger: resolveBlock(LEDGER_SPEC).text,
      registry: { ordinary: ordinary(), companions: companions().map(c => ({ file: c.file, whenToUse: resolveBlock(c.whenToUse).text, blocks: c.blocks })) },
      ...profilePart(meta),
    },
  }
}

// ---------- the wave stages' inputs ----------
const HUNT_PARTS = ['hunterMethod', 'promotion', 'validationRules', 'hunterResult', 'schema_confirmed', 'schema_needs_validation']

// hunter IDs h<wave>-<NN>, in numeric order (so h1-100 follows h1-99)
const hunterOrder = id => { const m = /^h(\d+)-(\d+)$/.exec(id); return m ? [Number(m[1]), Number(m[2])] : [Infinity, 0] }
const byHunter = (a, b) => { const [x, y] = [hunterOrder(a.agent_id), hunterOrder(b.agent_id)]; return x[0] - y[0] || x[1] - y[1] || (a.agent_id < b.agent_id ? -1 : 1) }
// What upstream's part 3 of the hunter prompt names: the coverage ID, subsystem, boundary, starting paths, and the unit's block map.
const assignmentOf = u => ({
  coverage_id: u.coverage_id, surface: u.surface, boundary: u.boundary, subsystem: u.subsystem, attack_class: u.attack_class, ...(u.lifecycle !== undefined && { lifecycle: u.lifecycle }),
  starting_paths: u.starting_paths, ordinary_attack_class_block: u.ordinary_attack_class_block, selected_companion_blocks: u.selected_companion_blocks, excluded_blocks: u.excluded_blocks, prior_status: u.prior_status,
})

// The hunt stage: one hunter per agent_id plan-wave assigned, each with its units, the ledger's carried exclusions (fingerprint, title and root
// cause only: HUNTING.md part 8) and the coverage IDs its peers own. The shared upstream parts go in once, and each distinct block once, by reference:
// the script is the size of the blocks the wave names, not of the hunters times the blocks (retro entry 38 records why not files the agent reads).
export function huntInput(runDir, run, next) {
  const assigned = run.ledger.filter(u => u.status === 'in_progress')
  if (!assigned.length) refuse('no unit is in_progress: plan-wave assigns the units a wave hunts')
  const owners = new Map()
  for (const u of assigned) owners.set(u.agent_id, [...(owners.get(u.agent_id) ?? []), u])
  // Part 8: the root causes of same-source prior confirmed findings, for every hunter. The unit that carries such a record is its verifier's, not a
  // hunter's (it stays planned), so the list is the whole ledger's: a hunter must not report what an earlier run confirmed on source that has not changed.
  const exclusions = [...new Map(run.ledger.flatMap(u => u.carried_exclusions ?? []).map(e => [e.fingerprint, { fingerprint: e.fingerprint, title: e.title, root_cause: e.root_cause }])).values()]
    .sort((a, b) => (a.fingerprint < b.fingerprint ? -1 : a.fingerprint > b.fingerprint ? 1 : 0))
  const hunters = [...owners].map(([agent_id, units]) => ({
    agent_id, units: units.map(assignmentOf), exclusions,
    peers: assigned.filter(u => u.agent_id !== agent_id).map(u => u.coverage_id).sort(),
  })).sort(byHunter)
  const refs = [...new Set(assigned.flatMap(u => [u.ordinary_attack_class_block, ...u.selected_companion_blocks]).filter(r => typeof r === 'string'))].sort()
  const p = parts()
  return {
    ...baseInput(runDir, run.meta, 'hunt'), wave: next.wave, architecture_md: architectureOf(runDir), hunters,
    blocks: Object.fromEntries(refs.map(r => [r, blockText(r)])), parts: Object.fromEntries(HUNT_PARTS.map(k => [k, p[k].text])),
  }
}

// A unit as the critic needs it: the semantic fields, the block map, the state and the evidence's shape (HUNTING.md: the critic checks units "closed without
// paths/checks"). Left out: a check's result prose and its own path list (the unit's reviewed_paths is their union), priority and hardening notes, and the
// bookkeeping of earlier runs' evidence; cut: any text over 300 characters and any list over 20 entries. The full ledger stays on disk.
function compactUnit(u) {
  let cut = false
  const text = v => { const t = clipText(v); if (t !== v) cut = true; return t }
  const list = (a, f = x => x) => { if (!Array.isArray(a)) return a; if (a.length > CLIP.list) cut = true; return a.slice(0, CLIP.list).map(f) }
  const out = {
    coverage_id: u.coverage_id, surface: text(u.surface), boundary: text(u.boundary), subsystem: text(u.subsystem), attack_class: text(u.attack_class), ...(u.lifecycle !== undefined && { lifecycle: text(u.lifecycle) }),
    starting_paths: list(u.starting_paths, text), ordinary_attack_class_block: u.ordinary_attack_class_block, selected_companion_blocks: list(u.selected_companion_blocks),
    excluded_blocks: list(u.excluded_blocks, e => ({ block: e.block, reason: text(e.reason) })),
    prior_status: u.prior_status, status: u.status, wave: u.wave, agent_id: u.agent_id, reviewed_paths: list(u.reviewed_paths, text),
    checks: list(u.local_checks, c => ({ agent_id: c.agent_id, method: c.method, invariant: text(c.invariant) })),
    result_fingerprints: list(u.result_fingerprints), unresolved: list(u.unresolved, text),
    attempts: list(u.attempts, a => ({ wave: a.wave, status: a.status, agent_id: a.agent_id, result_fingerprints: list(a.result_fingerprints) })),
    ...(u.prior_leads && { prior_leads: list(u.prior_leads) }),
  }
  return cut ? { ...out, truncated: true } : out
}

export function criticInput(runDir, run, next) {
  const pool = readJson(join(runDir, 'candidates.json')) ?? []
  return {
    ...baseInput(runDir, run.meta, 'critic'), ...profileName(run.meta), kind: next.kind, wave: next.wave, ...waveBeforeCritic(runDir, run, next.wave), architecture_md: architectureOf(runDir), ledger: run.ledger.map(compactUnit),
    candidates: (Array.isArray(pool) ? pool : []).map(c => ({ fingerprint: c.fingerprint, proposed_verdict: c.proposed_verdict, units: c.units, hunter_ids: c.hunter_ids })),
    transitionContext: criticTransitionContext(run.ledger.map(({ coverage_id, status }) => ({ coverage_id, status }))),
    prior: priorSummary(runDir), parts: { criticSection: blockText(CRITIC_SECTION), ...profilePart(run.meta) },
  }
}

// The newest critic that answered, `last`: its kind, wave and result, from the stage that holds all three (stage-state.json has one `wave`, which the next wave moves on), and the stage whose
// saved result made the units for what it found, or null (`minted`; a minter's result the ledger refused is saved too, and named in MINT_FEEDBACK, and by a native run also in the stage's own receipt, which stays when that file is deleted). `asked` says a critic was sent after it that gave no usable result.
const CRITIC_STAGE = /^critic-(post-wave|final-clean)-w(\d+)$/
export function criticsOf(runDir, meta) {
  let refused = new Set()
  try { refused = new Set(readAttempts(runDir, MINT_FEEDBACK).map(a => a.stage)) } catch { /* damaged: its own advice is to delete it, which is to forget them; the report must not wait for that */ }
  const stages = listStages(runDir)
  const answer = st => { let r; try { r = readJson(join(st.dir, 'result.json')) } catch { r = undefined }; return isObj(r) && r.status === 'done' && isObj(r.results) ? r.results : null }
  const found = stages.filter(st => CRITIC_STAGE.test(st.label)).map(st => ({ ...st, result: answer(st)?.critic })).findLast(st => st.result !== undefined && criticResultProblems(st.result).length === 0)
  const asked = Object.entries(isObj(meta.stage_spend) ? meta.stage_spend : {}).some(([name, agents]) => agents > 0 && Number(/^(\d+)-critic-/.exec(name)?.[1] ?? 0) > (found?.seq ?? 0))
  if (found === undefined) return { last: null, asked }
  const [, kind, wave] = CRITIC_STAGE.exec(found.label), mint = stages.findLast(st => st.label === `mint-${kind}-w${wave}`)
  return { last: { kind, wave: Number(wave), result: found.result, minted: mint && answer(mint) !== null && !refused.has(mint.name) && !receiptSaysRejected(mint) ? mint.name : null }, asked }
}

// What the critic returned, as apply saved it. When critic.json is missing or damaged after the critic step was saved, the critic stage cannot be run
// again (`next` is past it), so it is rebuilt from the newest applied critic stage's result, which holds the same JSON; with none, the refusal says so.
function readCritic(runDir, run) {
  const valid = c => c !== undefined && criticResultProblems(c).length === 0
  let critic
  try { critic = readJson(join(runDir, 'critic.json')) } catch { critic = undefined }   // a file that is not JSON is as good as none
  if (valid(critic)) return critic
  const { last } = criticsOf(runDir, run.meta)
  if (last !== null && last.kind === run.state.critic_kind && last.wave === run.state.wave) {
    writeJson(join(runDir, 'critic.json'), last.result)
    return last.result
  }
  return refuse('critic.json is missing or not what apply wrote, and no applied critic stage holds its result to rebuild it from: the critic step is saved, so the critic stage cannot be run again from here')
}

// The gaps to mint: the critic's missing_units and the hunters' queued `uncovered`, in that order (apply-critic counts them the same way), each tagged with where it came from.
export function mintInput(runDir, run, next) {
  const critic = readCritic(runDir, run)
  const kind = run.state.critic_kind   // the critic whose gaps these are: set when its result was saved
  const queue = readJson(join(runDir, 'uncovered.json')) ?? []
  const proposals = [
    ...critic.missing_units.map(u => ({ ...clipValue(u), source: `the wave ${next.wave} critic` })),
    ...(Array.isArray(queue) ? queue : []).map(({ hunter_id, wave, ...rest }) => ({ ...clipValue(rest), source: `hunter ${clipText(String(hunter_id))}, wave ${wave}` })),
  ]
  return {
    ...baseInput(runDir, run.meta, 'mint'), wave: next.wave, kind, profile: run.meta.profile, scope_paths: run.meta.scope_paths, architecture_md: architectureOf(runDir), proposals,
    existing: run.ledger.map(u => u.coverage_id), ...feedbackFor(runDir, MINT_FEEDBACK, `${next.wave}:${kind}`),
    parts: { ledger: blockText(LEDGER_SPEC), registry: { ordinary: ordinary(), companions: companions().map(c => ({ file: c.file, whenToUse: blockText(c.whenToUse), blocks: c.blocks })) }, ...profilePart(run.meta) },
  }
}

// `step` may run only when `audit-run.mjs next` names it: every Workflow step has a planner and an applier below.
function expectStage(run) {
  const next = nextStep(run)
  if (RUNNERS[next.step] !== 'workflow') refuse(`the next step is not a Workflow stage: ${formatNext(next)}`)
  return next
}

// The budget gate for a stage that needs the final critic's reserve: when it is gone, no agent is launched, every planned unit is deferred and the
// run ends incomplete with upstream's reason (SKILL.md, "Cost budget").
function stopOnCriticBudget(runDir, run, step, who) {
  if (!criticBudgetExhausted(run.meta)) return
  const deferred = stopHunting(runDir, REASONS.critic, run)
  appendEvent(runDir, { cmd: 'plan', stage: step, result: 'refused', reason: REASONS.critic, counts: { deferred } })
  refuse(`${REASONS.critic}: the budget no longer covers ${who} (--budget ${run.meta.budget}, ${run.meta.agents_spent} spent); no agent was launched, ${deferred} planned unit(s) were deferred and the run is marked incomplete`)
}

// ---------- a step the provider declined (declined-steps.mjs) ----------
// Without a critic or a minter the hunt cannot go on: what is still planned is deferred, and the candidates it has are validated.
function endHuntDeclined(runDir, run, step) {
  const why = leaveOut(runDir, [step])
  return { why, deferred: stopHunting(runDir, PROVIDER_DECLINED, run) }
}
// Asked before a stage is planned: a step declined earlier at this commit, by this run or another, is not sent. The budget's gate comes first: what it would not have paid for is no gap.
function stopOnDecline(runDir, run, step, who) {
  if (!isDeclined(runDir, step)) return
  const { why, deferred } = endHuntDeclined(runDir, run, step)
  appendEvent(runDir, { cmd: 'plan', stage: step, result: 'refused', reason: PROVIDER_DECLINED, counts: { deferred } })
  refuse(`${who} was ${why} at this commit and is not asked again; hunting stops here, ${deferred} planned unit(s) were deferred, and what was found is still validated`)
}
// Without a synthesizer, or without any researcher, there is nothing to hunt: the run ends with its report.
function stopReconOnDecline(runDir, part) {
  const areas = RECON_IDS.map(STEPS.recon)
  const steps = isDeclined(runDir, STEPS.synthesis) ? [STEPS.synthesis] : part === 'facts' && areas.every(s => isDeclined(runDir, s)) && !earlierAnswers(runDir).size ? areas : []
  if (!steps.length) return
  const why = endWithout(runDir, steps)
  appendEvent(runDir, { cmd: 'plan', stage: 'recon', result: 'refused', reason: PROVIDER_DECLINED, part })
  refuse(`${steps.length > 1 ? 'every reconnaissance researcher' : 'the synthesizer of the coverage units'} was ${why} at this commit and is not asked again; without it nothing can be hunted, so no agent was launched. An audit on another provider can do it`)
}
// A stage that came back without a result because its agent was declined is settled here, as done without it. Null for any other escalation, which is planned again.
function settleDeclined({ runDir, run, stage, input, result, event, notes }) {
  // The cost and the result are saved first, and `goWithout` moves the run on last, as in every applier.
  const finish = (steps, effect, goWithout) => {
    recordSpend(runDir, stage.name, result.budgetSpent)
    writeJson(join(stage.dir, 'result.json'), result)
    event('declined', {}, PROVIDER_DECLINED)
    notes.push(`${steps.join(', ')}: ${goWithout(runDir, steps)}; ${effect}`)
    return { summary: `${input.part} declined=true agents=${result.budgetSpent}`, notes, then: `node audit-run.mjs next ${runDir}` }
  }
  if (input.part === 'facts') {
    // An area that was left out from the start came back with a placeholder, not with facts.
    const now = isObj(result.results) && Array.isArray(result.results.facts) ? result.results.facts.filter(f => isObj(f) && !Object.hasOwn(input.skip ?? {}, f.agent)) : []
    const unanswered = RECON_IDS.filter(id => isDeclined(runDir, STEPS.recon(id)) && !now.some(f => f.agent === id)), earlier = unanswered.length ? earlierAnswers(runDir) : new Map()
    const got = [...now, ...unanswered.filter(id => earlier.has(id)).map(id => earlier.get(id))]
    const missing = RECON_IDS.filter(id => !got.some(f => f.agent === id))
    // Every one answered in this round, or another failure among the missing: the next plan asks that researcher again, and leaves out the declined ones.
    if (now.length === RECON_IDS.length || !missing.every(id => isDeclined(runDir, STEPS.recon(id)))) return null
    if (!got.length) return finish(missing.map(STEPS.recon), 'nothing can be hunted, and the run ends with its report', endWithout)
    const why = leaveOut(runDir, missing.map(STEPS.recon))
    if (missing.length) notes.push(`reconnaissance goes on without ${missing.join(', ')}: ${why}`)
    const facts = RECON_IDS.map(id => got.find(f => f.agent === id) ?? { agent: id, items: [], limits: [notResearched(why)] })
    return APPLIERS.recon({ runDir, run, stage, input, result: { ...result, status: 'done', results: { part: 'facts', facts } }, event, notes })
  }
  const step = { synthesize: STEPS.synthesis, critic: STEPS.critic, mint: STEPS.mint, consolidate: STEPS.consolidate }[input.part]
  if (step === undefined || !isDeclined(runDir, step)) return null
  if (step === STEPS.synthesis) return finish([step], 'nothing can be hunted, and the run ends with its report', endWithout)
  if (step === STEPS.consolidate) return finish([step], 'the candidates are validated as they stand', (dir, steps) => { const why = leaveOut(dir, steps); closeConsolidation(dir, why); return why })
  return finish([step], 'hunting stops, what is still planned is deferred, and what was found is still validated', () => endHuntDeclined(runDir, run, step).why)
}

// How each step is planned: the stage directory's label, the part, and the input. A gate that stops the stage refuses here, before anything is written.
const PLANNERS = {
  recon(runDir, run) {
    const part = existsSync(join(runDir, 'recon-facts.json')) ? 'synthesize' : 'facts'
    // The strict gate before any agent runs, again for this part: a retry must not spend past a budget the run was given (SKILL.md: never exceed it silently).
    const gate = reconGate(run.meta.profile, run.meta.budget, run.meta.agents_spent, part)
    if (!gate.ok) {
      markIncomplete(runDir, gate.reason)
      appendEvent(runDir, { cmd: 'plan', stage: 'recon', result: 'refused', reason: gate.reason, part })
      refuse(`${gate.reason}: the ${part === 'facts' ? 'researchers need' : 'synthesizer needs'} ${gate.needed} more calls with the reserves and ${run.meta.budget - run.meta.agents_spent} are left (--budget ${run.meta.budget}, ${run.meta.agents_spent} spent); no agent was launched and the run is marked incomplete`)
    }
    stopReconOnDecline(runDir, part)
    return { label: `recon-${part}`, part, input: reconInput(runDir, run.meta, part) }
  },
  hunt(runDir, run, next) {
    const input = huntInput(runDir, run, next)
    if (run.meta.budget !== null) {
      // plan-wave sized this wave to the budget at the time. Gated again, so a re-plan (a crash left the step unsaved after the hunt was applied) cannot spend
      // the hunters twice: with the final critic's reserve gone the run ends, and when the reserves no longer leave room for these hunters none launches.
      stopOnCriticBudget(runDir, run, 'hunt', 'the hunters')
      const left = run.meta.budget - run.meta.agents_spent
      const allowance = waveAllowance(run.meta.profile, left)
      if (allowance.hunters < input.hunters.length) {
        const deferred = deferHunting(runDir, REASONS.reserve, run)
        appendEvent(runDir, { cmd: 'plan', stage: 'hunt', result: 'refused', reason: REASONS.reserve, counts: { deferred } })
        refuse(`${REASONS.reserve}: ${left} agent(s) are left (--budget ${run.meta.budget}, ${run.meta.agents_spent} spent) and this wave's ${input.hunters.length} hunter(s) would take what upstream reserves for the critics and the validation; no hunter was launched, ${deferred} unit(s) were deferred`)
      }
    }
    return { label: `hunt-w${next.wave}`, part: 'hunt', input }
  },
  critic(runDir, run, next) {
    stopOnCriticBudget(runDir, run, 'critic', 'the critic')
    stopOnDecline(runDir, run, STEPS.critic, 'the coverage critic')
    return { label: `critic-${next.kind}-w${next.wave}`, part: 'critic', input: criticInput(runDir, run, next) }
  },
  mint(runDir, run, next) {
    const input = mintInput(runDir, run, next), label = `mint-${input.kind}-w${next.wave}`, { last } = criticsOf(runDir, run.meta), newest = listStages(runDir).at(-1)
    // A session that ended between saving the minter's result and its step: that work is paid for, and planning it again could stop the hunt for a budget it does not need. Only the newest stage
    // can be applied, so an older saved result does not hold the run.
    if (last?.minted && last.minted === newest.name && newest.label === label) refuse(`${last.minted} has a saved result that was not finished: apply it again with audit-stage.mjs apply ${runDir} ${join(runDir, 'stages', last.minted, 'result.json')}`)
    if (input.proposals.length) stopOnCriticBudget(runDir, run, 'mint', 'the minter')   // with nothing to mint no agent is called, so nothing is gated
    if (input.proposals.length) stopOnDecline(runDir, run, STEPS.mint, 'the minter')
    return { label, part: 'mint', input }
  },
  consolidate: (runDir, run) => ({ label: 'consolidate', part: 'consolidate', input: consolidateInput(runDir, run) }),   // skips itself (and says so) when there is nothing to group or no room
  // A batch of the candidates still pending, as many as one script holds and the budget funds: `next` says validate again until none is.
  validate(runDir, run) {
    const input = validateInput(runDir, run)
    return { label: `validate-r${input.round}`, part: 'validate', input }
  },
  // Phase 5, in rounds: a record's first verifier, then (for a material replacement) a new independent one, a retry after a discarded result.
  verify(runDir, run) {
    const input = verifyInput(runDir, run)
    return { label: `verify-r${input.round}`, part: 'verify', input }
  },
}

export function planStage(runDir) {
  const started = Date.now()
  const run = loadRun(runDir)
  const next = expectStage(run)
  const planned = PLANNERS[next.step](runDir, run, next)
  const stage = openStage(runDir, planned.label)
  const input = join(stage.dir, 'input.json'), script = join(stage.dir, 'run.js')
  writeJson(input, planned.input)
  const r = spawnSync(process.execPath, [RUN_SCRIPT, SEAM, input, WORKFLOW_FILE, script], { encoding: 'utf8' })
  if (r.status !== 0 || !r.stdout.startsWith('run-script: wrote')) refuse(`run-script.mjs did not write the run script: ${(r.stdout + r.stderr).trim().split('\n').at(-1)}`)
  const bytes = statSync(script).size
  if (bytes > MAX_SCRIPT_BYTES && WAVE_STAGES.includes(next.step)) {
    // The Workflow tool would refuse this script and nothing here can split the input, so the stage can never run: the run ends, as upstream's early stop says
    // (mark every untouched unit deferred, disclose the gap), instead of staying at a step that cannot be planned.
    rmSync(stage.dir, { recursive: true, force: true })
    const deferred = stopHunting(runDir, STAGE_TOO_LARGE, run)
    appendEvent(runDir, { cmd: 'plan', stage: next.step, result: 'refused', reason: STAGE_TOO_LARGE, counts: { deferred, script_bytes: bytes } })
    refuse(`${STAGE_TOO_LARGE}: the ${next.step} stage's input would make a run script of ${bytes} bytes, over the ${MAX_SCRIPT_BYTES} this version sends one prompt of; no agent was launched, ${deferred} unit(s) were deferred and the run is marked incomplete`)
  }
  if (bytes > MAX_SCRIPT_BYTES) {
    rmSync(script)
    refuse(`the run script would be ${bytes} bytes; the Workflow tool refuses a script file over 524288 bytes and this version stops at ${MAX_SCRIPT_BYTES} (input: ${statSync(input).size} bytes).${next.step === 'recon' ? ' If the facts are the cause, delete recon-facts.json and plan again to run the facts part afresh' : ''}`)
  }
  appendEvent(runDir, { cmd: 'plan', stage: next.step, result: 'ok', duration_ms: Date.now() - started, part: planned.part, stage_dir: stage.name, script_bytes: bytes })
  return { step: next.step, part: planned.part, stage, script, bytes, returned: join(stage.dir, 'returned.json') }
}

// ---------- native plan capture ----------
// planNativeStage: planStage plus a capture marker in the stage directory, so a still-pending stage is returned as captured and never re-planned
// against changed budget or evidence. It adds no scheduler: the step comes from nextStep via expectStage (inside planStage) and again here.
// NOT solved here: the marker is written after planStage returns, so a crash between the two leaves an unmarked pending stage that this refuses
// (explicitly, never guessed at); atomic creation and recovery of that window, and dispatch/spend integration, are separate work.
export const NATIVE_CAPTURE_FILE = 'native-capture.json'
const sha256File = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const HEX64 = /^[0-9a-f]{64}$/
const nativeInvocation = m => createHash('sha256').update(`${m.stage}\n${m.step}\n${m.part}\n${m.input_sha256}\n${m.workflow_sha256}`).digest('hex')

function readCapture(stage) {
  let marker
  try { marker = readJson(join(stage.dir, NATIVE_CAPTURE_FILE)) } catch { marker = null }
  if (marker === undefined) return undefined
  const ok = isObj(marker) && marker.version === 1 && marker.native === true && isText(marker.step) && isText(marker.part) && typeof marker.label === 'string' && marker.stage === stage.name &&
    ['input_sha256', 'script_sha256', 'workflow_sha256', 'invocation_id'].every(k => typeof marker[k] === 'string' && HEX64.test(marker[k])) &&
    Object.keys(marker).length === 11 && Number.isSafeInteger(marker.bytes) && marker.bytes > 0 && marker.bytes <= MAX_SCRIPT_BYTES
  if (!ok) refuse(`${stage.name}/${NATIVE_CAPTURE_FILE} is not what planNativeStage wrote; it is not reset or replaced: a person must decide what to do with this stage`)
  return marker
}

// result.json is written before the owning applier finishes its state writes.
// This separate native receipt records that apply returned (or semantically
// refused). Without it, reuse the saved result instead of buying another leaf.
const NATIVE_APPLICATION_FILE = 'native-application.json'
export function recordNativeApplication(plan, outcome) {
  if (!['applied', 'rejected'].includes(outcome)) refuse('invalid native application outcome')
  writeJson(join(plan.stage.dir, NATIVE_APPLICATION_FILE), {
    version: 1, invocation_id: plan.invocationId, result_sha256: sha256File(join(plan.stage.dir, 'result.json')), outcome,
  })
}
// Whether that receipt says the ledger refused this very result. False when it cannot say: pendingNativeApplication is what refuses a damaged one.
function receiptSaysRejected(stage) {
  try {
    const receipt = readJson(join(stage.dir, NATIVE_APPLICATION_FILE))
    return receipt?.outcome === 'rejected' && receipt.result_sha256 === sha256File(join(stage.dir, 'result.json'))
  } catch { return false }
}
export function pendingNativeApplication(runDir) {
  const stage = listStages(runDir).at(-1)
  if (!stage?.done || !existsSync(join(stage.dir, NATIVE_CAPTURE_FILE))) return null
  const marker = readCapture(stage)
  const input = join(stage.dir, 'input.json'), script = join(stage.dir, 'run.js'), returned = join(stage.dir, 'result.json')
  if (sha256File(input) !== marker.input_sha256 || sha256File(script) !== marker.script_sha256 ||
    sha256File(WORKFLOW_FILE) !== marker.workflow_sha256 || marker.invocation_id !== nativeInvocation(marker)) refuse('native application capture changed; not replayed')
  const captured = readJson(input)
  if (captured.stage !== marker.step || captured.part !== marker.part || statSync(script).size !== marker.bytes) refuse('native application capture bindings changed; not replayed')
  const receipt = readJson(join(stage.dir, NATIVE_APPLICATION_FILE))
  if (receipt !== undefined) {
    if (!isObj(receipt) || Object.keys(receipt).length !== 4 || receipt.version !== 1 ||
      receipt.invocation_id !== marker.invocation_id || receipt.result_sha256 !== sha256File(returned) ||
      !['applied', 'rejected'].includes(receipt.outcome)) refuse('native application receipt changed; not replanned')
    return null
  }
  return { step: marker.step, part: marker.part, stage, script, bytes: marker.bytes, returned, captured: true, invocationId: marker.invocation_id }
}

// The native critic stage: the same stage directory, capture marker and applier as every stage, but the input is a manifest of full-evidence
// partitions (critic-stage.mjs, critic-partitions.mjs) rather than one clipped script. Nothing is clipped and no limit is raised: a unit whose evidence
// cannot fit one script ends the run as every wave stage does. The dispatch is native-critic.mjs's; this only plans and writes.
function planCriticPartitionStage(runDir, run, next) {
  const started = Date.now()
  stopOnCriticBudget(runDir, run, 'critic', 'the critic')
  stopOnDecline(runDir, run, STEPS.critic, 'the coverage critic')
  let manifest
  try { manifest = planCriticManifest(runDir, run, next, readFileSync(WORKFLOW_FILE, 'utf8')) } catch (e) {
    if (e?.code !== 'STAGE_INPUT_TOO_LARGE') throw e
    const deferred = stopHunting(runDir, STAGE_TOO_LARGE, run)
    appendEvent(runDir, { cmd: 'plan', stage: 'critic', result: 'refused', reason: STAGE_TOO_LARGE, counts: { deferred } })
    refuse(`${STAGE_TOO_LARGE}: one unit's full evidence does not fit a ${MAX_SCRIPT_BYTES}-byte critic script and nothing was clipped; no agent was launched, ${deferred} unit(s) were deferred and the run is marked incomplete`)
  }
  const stage = openStage(runDir, `critic-${next.kind}-w${next.wave}`)
  const manifestFile = join(stage.dir, CRITIC_MANIFEST_FILE), input = join(stage.dir, 'input.json'), script = join(stage.dir, 'run.js')
  writeJson(manifestFile, manifest)
  writeJson(input, criticStageInput(manifest, next, readFileSync(manifestFile, 'utf8')))
  writeFileSync(script, criticStageScript(manifest))
  const bytes = statSync(script).size
  appendEvent(runDir, { cmd: 'plan', stage: 'critic', result: 'ok', duration_ms: Date.now() - started, part: 'critic', stage_dir: stage.name, script_bytes: bytes, partitions: manifest.partitions.length })
  return { step: 'critic', part: 'critic', stage, script, bytes, returned: join(stage.dir, 'returned.json') }
}

export function planNativeStage(runDir) {
  if (pendingNativeApplication(runDir)) refuse('a saved native stage result awaits application recovery; it cannot be replanned')
  const run = loadRun(runDir)
  const next = expectStage(run)
  const last = listStages(runDir).at(-1)
  if (last && !last.done) {
    const marker = readCapture(last)
    if (marker === undefined) refuse(`${last.name} is planned and not applied, and has no native capture marker: it may or may not have been dispatched, so it is not adopted; nothing was changed`)
    if (marker.step !== next.step || marker.label !== last.label) refuse(`${last.name} was captured for ${marker.step}, and the next step is ${next.step}: not reset; nothing was changed`)
    const input = join(last.dir, 'input.json'), script = join(last.dir, 'run.js')
    if (!existsSync(input) || !existsSync(script)) refuse(`${last.name} is missing input.json or run.js: not replanned; nothing was changed`)
    if (sha256File(input) !== marker.input_sha256) refuse(`${last.name}/input.json changed since it was captured: not replanned; nothing was changed`)
    if (sha256File(script) !== marker.script_sha256) refuse(`${last.name}/run.js changed since it was captured: not replanned; nothing was changed`)
    if (sha256File(WORKFLOW_FILE) !== marker.workflow_sha256) refuse(`the workflow source changed since ${last.name} was captured: not replanned; nothing was changed`)
    const capturedInput = readJson(input)
    if (marker.invocation_id !== nativeInvocation(marker) || statSync(script).size !== marker.bytes ||
      capturedInput.stage !== marker.step || capturedInput.part !== marker.part) refuse(`${last.name} capture bindings changed: not replanned; nothing was changed`)
    return { step: marker.step, part: marker.part, stage: last, script, bytes: marker.bytes, returned: join(last.dir, 'returned.json'), captured: true, invocationId: marker.invocation_id }

  }
  const out = next.step === 'critic' ? planCriticPartitionStage(runDir, run, next) : planStage(runDir)
  const input = join(out.stage.dir, 'input.json')
  const inputDigest = sha256File(input), workflowDigest = sha256File(WORKFLOW_FILE)
  writeJson(join(out.stage.dir, NATIVE_CAPTURE_FILE), {
    version: 1, native: true, step: out.step, part: out.part, label: out.stage.label, stage: out.stage.name, bytes: out.bytes,
    input_sha256: inputDigest, script_sha256: sha256File(out.script), workflow_sha256: workflowDigest,
    invocation_id: createHash('sha256').update(`${out.stage.name}\n${out.step}\n${out.part}\n${inputDigest}\n${workflowDigest}`).digest('hex'),
  })
  return { ...out, captured: false, invocationId: readCapture(out.stage).invocation_id }
}

// ---------- completed stage rejections ----------
// An applier that has finished every write a rejection needs (spend, result.json, the owning event) brands the very Refusal it throws, so
// native application can tell "this stage completed and was rejected" from an operational failure (an I/O error, a missing input) escaping
// the same code. Authority is the object's identity in this module-private WeakMap: no class name, message, code or field grants it, and the
// query reads nothing from the value, so a Proxy or accessor runs no hook.
const COMPLETED_REJECTION_KINDS = ['semantic', 'escalation']
const completedRejections = new WeakMap()
export function completedStageRejection(value) {
  return completedRejections.get(value) ?? null   // WeakMap.get answers undefined for a primitive and never touches an object's properties
}
// Throws the existing Refusal for `message`, branded as a completed rejection of `kind`. Call it only as the last statement of a branch whose
// required writes all returned; it is passed to applyValidate/applyVerify only through the context applyStage builds.
function rejectCompleted(message, kind) {
  if (!COMPLETED_REJECTION_KINDS.includes(kind)) throw new TypeError(`unknown completed rejection kind ${JSON.stringify(kind)}`)
  try { refuse(message) } catch (e) { completedRejections.set(e, kind); throw e }
}

// ---------- apply ----------
// What the workflow returns, as an untrusted value: the contract of security-audit-flow.js.
function resultProblems(result, input) {
  if (!isObj(result)) return ['the result is not a JSON object']
  if (!('status' in result) && typeof result.agentCount === 'number') return ['this is a Workflow output file with no `result`: the run did not return one (its summary and logs say why), so plan the stage again']
  const p = []
  if (result.status !== 'done' && result.status !== 'escalate') p.push(`status is ${show(result.status)}, not done or escalate`)
  if (typeof result.reason !== 'string') p.push('reason is not a string')
  if (result.stage !== input.stage) p.push(`stage is ${show(result.stage)}, but the stage planned is ${input.stage}`)
  if (!Array.isArray(result.history)) p.push('history is not an array')
  if (!Number.isSafeInteger(result.budgetSpent) || result.budgetSpent < 0 || result.budgetSpent > 1000) p.push(`budgetSpent is ${show(result.budgetSpent)}, not an integer from 0 to 1000 (a workflow runs at most 1000 agents)`)
  if (result.status === 'done' && !(isObj(result.results) && result.results.part === input.part)) p.push(`a done result must carry results for part ${input.part}`)
  return p
}

// A synthesizer or minter result the ledger would refuse is not saved as the step's, so the run is not left at a step with no way back: the cost is
// recorded, the reasons kept in `file` (one entry per stage, so applying one twice counts once; a mint entry carries its scope) and sent back by the next
// plan, and a second refusal ends the run. `giveUp` does what ending it means for this stage. Always refuses.
function refuseResult({ runDir, stage, result, event, file, scope, problems, what, then, giveUp }) {
  const attempts = readAttempts(runDir, file)
  const others = attempts.filter(a => a.stage !== stage.name)
  const mine = [...others.filter(a => a.scope === scope), { stage: stage.name, ...(scope !== undefined && { scope }), problems: problems.slice(0, 20).map(x => x.slice(0, 400)) }]
  writeJson(join(runDir, file), { version: 1, attempts: [...others.filter(a => a.scope !== scope), ...mine] })
  recordSpend(runDir, stage.name, result.budgetSpent)
  writeJson(join(stage.dir, 'result.json'), result)
  const last = mine.length >= MAX_SYNTH_ATTEMPTS
  if (last) giveUp()
  event(last ? 'failed' : 'refused', { counts: { problems: problems.length, attempt: mine.length } }, last ? LEDGER_FAILED : 'the ledger would not accept the units')
  return rejectCompleted(`${what} (${problems.length} problem(s)): ${problems[0].slice(0, 200)}${problems.length > 1 ? ` (and ${problems.length - 1} more, in ${file})` : ''} (attempt ${mine.length} of ${MAX_SYNTH_ATTEMPTS}${last ? `: the run is marked incomplete (${LEDGER_FAILED}), and the reasons are in ${file}` : `; ${then}`})`, 'semantic')
}

// One applier per step: it checks the part of the result that is its own, writes the files `then` names, records the cost, saves result.json, and
// saves the step last. It returns {summary, notes, then}, or refuses.
const APPLIERS = {
  recon({ runDir, stage, input, result, event, notes }) {
    if (input.part === 'facts') {
      const answered = input.skip ? earlierAnswers(runDir) : new Map()
      const returned = Array.isArray(result.results.facts) ? result.results.facts.map(f => (Object.hasOwn(input.skip ?? {}, f?.agent) && answered.get(f.agent)) || f) : result.results.facts
      const { facts, dropped } = checkFacts(join(runDir, 'tree'), returned)
      const kept = facts.reduce((n, f) => n + f.items.length, 0)
      for (const f of facts) {
        const mine = dropped.filter(d => d.agent === f.agent)
        if (mine.length) notes.push(`recon-${f.agent}: dropped ${mine.length} (${mine.filter(d => d.kind === 'item').length} item(s), ${mine.filter(d => d.kind === 'limit').length} limit(s)), first: ${mine[0].reason}`)
      }
      if (kept === 0) {
        recordSpend(runDir, stage.name, result.budgetSpent)
        writeJson(join(stage.dir, 'result.json'), result)
        event('refused', { dropped: dropped.length }, 'no fact held')
        return rejectCompleted(`not one fact the researchers returned holds (${dropped.length} dropped); recon-facts.json is not written. Plan the stage again to retry it`, 'semantic')
      }
      writeJson(join(runDir, 'recon-facts.json'), { version: 1, facts, dropped: dropped.slice(0, MAX_DROPPED_LISTED), dropped_total: dropped.length })
      recordSpend(runDir, stage.name, result.budgetSpent)
      writeJson(join(stage.dir, 'result.json'), result)
      event('ok', { counts: { kept, dropped: dropped.length } })
      return { summary: `recon part=facts kept=${kept} dropped=${dropped.length} agents=${result.budgetSpent}`, notes, then: `node audit-stage.mjs plan ${runDir}` }
    }
    // synthesize: recon.json is what `audit-ledger.mjs seed` takes. An empty ordinary block is the schema's way of saying "none applies".
    const { architecture_md, units, focused_recon } = result.results
    if (!isText(architecture_md) || !Array.isArray(units) || units.length === 0 || !units.every(isObj) || !Array.isArray(focused_recon)) refuse('the synthesizer result needs architecture_md text, a non-empty list of unit objects and a focused_recon list; nothing was changed')
    const recon = { architecture_md, units: units.map(u => (u.ordinary_attack_class_block === '' ? { ...u, ordinary_attack_class_block: null } : u)), focused_recon }
    // What seed would do with it, asked now: a result seed would refuse is never saved as the step's.
    const problems = seedProblems(runDir, recon)
    if (problems.length) return refuseResult({ runDir, stage, result, event, file: SEED_FEEDBACK, scope: undefined, problems, what: "the synthesizer's units would not seed", then: 'plan the stage again: it is sent these reasons', giveUp: () => markIncomplete(runDir, LEDGER_FAILED) })
    writeJson(join(runDir, 'recon.json'), recon)
    recordSpend(runDir, stage.name, result.budgetSpent)
    writeJson(join(stage.dir, 'result.json'), result)
    advanceState(runDir, 'recon')   // last: a crash leaves the step behind its effects, never ahead of them
    event('ok', { counts: { units: units.length, focused_recon: focused_recon.length } })
    if (focused_recon.length) notes.push(`${focused_recon.length} area(s) the synthesizer says need their own reconnaissance agent were recorded in recon.json and not investigated: this version runs no focused reconnaissance`)
    return { summary: `recon part=synthesize units=${units.length} focused_recon=${focused_recon.length} agents=${result.budgetSpent}`, notes, then: `node audit-ledger.mjs seed ${runDir} ${join(runDir, 'recon.json')}` }
  },

  // hunt: one entry per planned hunter, each a result or null. merge-wave judges each result, unit by unit; a null returns that hunter's units to planned.
  hunt({ runDir, stage, input, result, event, notes }) {
    const ids = input.hunters.map(h => h.agent_id)
    const got = result.results.hunters
    if (!isObj(got) || Object.keys(got).length !== ids.length || !ids.every(id => Object.hasOwn(got, id) && (got[id] === null || isObj(got[id])))) refuse(`results.hunters must have exactly one entry per planned hunter (${ids.join(', ')}), each a result object or null; nothing was changed`)
    const ordered = Object.fromEntries(ids.map(id => [id, got[id]]))
    writeJson(join(runDir, 'hunter-results.json'), ordered)
    recordSpend(runDir, stage.name, result.budgetSpent)
    writeJson(join(stage.dir, 'result.json'), result)
    advanceState(runDir, 'hunt')
    const usable = ids.filter(id => ordered[id] !== null).length
    event('ok', { counts: { hunters: ids.length, usable } })
    if (usable < ids.length) notes.push(`${ids.length - usable} of ${ids.length} hunter(s) returned nothing usable (${result.reason}); merge-wave returns their units to planned and counts the failure`)
    return { summary: `hunt wave=${input.wave} hunters=${ids.length} usable=${usable} agents=${result.budgetSpent}`, notes, then: `node audit-ledger.mjs merge-wave ${runDir} ${join(runDir, 'hunter-results.json')}` }
  },

  critic({ runDir, stage, input, result, event, notes }) {
    const critic = result.results.critic
    const bad = criticResultProblems(critic)
    if (bad.length || result.results.kind !== input.kind) refuse(`the critic result is not upstream's JSON for a ${input.kind} critic: ${bad.join('; ') || `its kind is ${show(result.results.kind)}`}; nothing was changed`)
    writeJson(join(runDir, 'critic.json'), critic)
    recordSpend(runDir, stage.name, result.budgetSpent)
    writeJson(join(stage.dir, 'result.json'), result)
    advanceState(runDir, 'critic', { critic_kind: input.kind, wave: input.wave })   // the mint and apply-critic after it use this wave
    event('ok', { counts: { missing_units: critic.missing_units.length, reassign_ids: critic.reassign_ids.length, resolved_prior_leads: critic.resolved_prior_leads.length }, critic_stop: critic.stop })
    return { summary: `critic kind=${input.kind} id=${result.results.id} missing_units=${critic.missing_units.length} reassign_ids=${critic.reassign_ids.length} resolved_prior_leads=${critic.resolved_prior_leads.length} stop=${critic.stop} agents=${result.budgetSpent}`, notes, then: `node audit-stage.mjs plan ${runDir}` }
  },

  mint({ runDir, run, stage, input, result, event, notes }) {
    const units = result.results.units
    if (!Array.isArray(units) || !units.every(isObj)) refuse('the minter result needs a units list of objects; nothing was changed')
    const mint = { units: units.map(u => (u.ordinary_attack_class_block === '' ? { ...u, ordinary_attack_class_block: null } : u)) }
    // What apply-critic would do with it, asked now: upstream says fail on a collision and the parent never mints more than it was given.
    const problems = applyCriticProblems(runDir, readCritic(runDir, run), mint)
    if (problems.length) return refuseResult({ runDir, stage, result, event, file: MINT_FEEDBACK, scope: `${input.wave}:${input.kind}`, problems, what: "the minter's units would not apply", then: 'plan the stage again: it is sent these reasons', giveUp: () => stopHunting(runDir, LEDGER_FAILED, run) })
    writeJson(join(runDir, 'mint.json'), mint)
    recordSpend(runDir, stage.name, result.budgetSpent)
    writeJson(join(stage.dir, 'result.json'), result)
    advanceState(runDir, 'mint')
    event('ok', { counts: { proposals: input.proposals.length, units: units.length } })
    return { summary: `mint wave=${input.wave} proposals=${input.proposals.length} units=${units.length} agents=${result.budgetSpent}`, notes, then: `node audit-ledger.mjs apply-critic ${runDir} ${join(runDir, 'critic.json')} ${join(runDir, 'mint.json')}` }
  },

  consolidate(ctx) {
    if (!Array.isArray(ctx.result.results.groups)) refuse('the consolidate result needs a groups list; nothing was changed')
    return applyConsolidate(ctx)
  },

  // Only these two are handed rejectCompleted, for their completed all-null rounds; called directly they fall back to a plain refusal.
  validate: ctx => applyValidate({ ...ctx, rejectCompleted }),
  verify: ctx => applyVerify({ ...ctx, rejectCompleted }),
}

// The Workflow tool's own output file wraps what the script returned: { summary, agentCount, logs, result: { status, ... }, ... } (measured, claude 2.1.319).
// It is taken as it is, so the session never has to copy a result by hand; a bare result is taken too. A wrapper with no `result` (a run that did not return)
// is left as it is and refused by resultProblems, which names what is missing.
export function unwrapOutput(value) {
  return isObj(value) && !('status' in value) && !('stage' in value) && typeof value.agentCount === 'number' && isObj(value.result) ? value.result : value
}

// How many agents a Workflow output file with no result says ran: a run that was stopped or failed before it returned still spent them, and a strict budget is over what was spent.
// A whole number from 0 to 1000 (a workflow runs at most 1000 agents, as resultProblems bounds budgetSpent), else null: not a count to trust.
const lostAgents = value => (isObj(value) && !('status' in value) && Number.isSafeInteger(value.agentCount) && value.agentCount >= 0 ? Math.min(value.agentCount, 1000) : null)

export function applyStage(runDir, returnedFile) {
  const started = Date.now()
  const run = loadRun(runDir)
  const next = expectStage(run)
  // The newest stage, applied or not: a stage whose result.json is saved but whose step was not (a crash between the two) is finished by
  // applying the very same result again, and only that.
  const stage = listStages(runDir).at(-1)
  if (!stage) refuse('no stage is planned: run `audit-stage.mjs plan` first')
  const input = readJson(join(stage.dir, 'input.json'))
  if (!isObj(input)) refuse(`${stage.name} has no input.json: plan it again`)
  if (input.stage !== next.step) refuse(`${stage.name} was planned for ${show(input.stage)}, and the next step is ${next.step}: plan it again`)
  const result = unwrapOutput(readJson(resolve(returnedFile)))
  if (result === undefined) refuse(`${returnedFile} does not exist`)
  if (stage.done && !isDeepStrictEqual(readJson(join(stage.dir, 'result.json')), result)) refuse(`${stage.name} was already applied with a different result: plan the stage again`)
  const problems = resultProblems(result, input)
  if (problems.length) {
    // Charged once per file: the key carries a hash of what the file says, so the same file applied again is the same record, and another attempt is another.
    const lost = lostAgents(result)
    if (lost !== null) recordSpend(runDir, `${stage.name}-lost-${createHash('sha1').update(JSON.stringify(result)).digest('hex').slice(0, 8)}`, lost)
    refuse(`the result is not the workflow's: ${problems.join('; ')}; ${lost === null ? 'nothing was changed' : `the ${lost} agent(s) it says ran are recorded as spent, and nothing else was changed`}`)
  }
  const notes = []
  const event = (outcome, extra = {}, reason = null) => appendEvent(runDir, { cmd: 'apply', stage: next.step, result: outcome, reason, duration_ms: Date.now() - started, part: input.part, stage_dir: stage.name, agents: result.budgetSpent, ...extra })
  // The agents ran whatever they returned, so what they cost is recorded for an escalation too, and the result is kept.
  if (result.status === 'escalate') {
    const settled = settleDeclined({ runDir, run, stage, input, result, event, notes })
    if (settled) return settled
    recordSpend(runDir, stage.name, result.budgetSpent)
    writeJson(join(stage.dir, 'result.json'), result)
    event('escalated', {}, result.reason)
    return rejectCompleted(`${next.step} ${input.part} escalated: ${result.reason} (${result.budgetSpent} agent(s) spent; plan the stage again to retry it)`, 'escalation')
  }
  return APPLIERS[next.step]({ runDir, run, stage, input, result, event, notes })
}

// ---------- command line ----------
const USAGE = `usage: audit-stage.mjs plan <run dir>
       audit-stage.mjs apply <run dir> <returned.json>`

export function main(argv) {
  const [cmd, runArg, ...rest] = argv
  try {
    if (cmd === 'plan' && runArg !== undefined && rest.length === 0) {
      const out = planStage(resolve(runArg))
      console.log(`Call the Workflow tool with scriptPath ${out.script} and no args, then save the JSON it returns to ${out.returned}`)
      console.log(`AUDIT: OK plan ${out.step} part=${out.part} script=${out.script} bytes=${out.bytes} returned=${out.returned}`)
      return 0
    }
    if (cmd === 'apply' && runArg !== undefined && rest.length === 1) {
      const out = applyStage(resolve(runArg), rest[0])
      for (const n of out.notes) console.log(`note: ${n}`)
      console.log(`then: ${out.then}`)
      console.log(`AUDIT: OK apply ${out.summary}`)
      return 0
    }
    throw new Usage()
  } catch (e) {
    if (e instanceof Usage) { console.error(USAGE); return 2 }
    console.log(`AUDIT: FAIL ${e.message}`)
    return 1
  }
}

// Run as a command, also through the ~/.claude/skills symlink install.sh makes.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2))
}
