// native-declines.mjs - reads the declines out of the dispatch journals into the run's declined.json (declined-steps.mjs). The journal saves how every leaf ended before anything
// else happens, so it is the only record of a decline: this run's own journal, and those of the other runs of the repository, whether `init` found them (prior-runs.json) or they were made
// since, compatible or not.
import { lstatSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { CODEX_PROVIDER, CODEX_PROVIDER_CODES } from '../../../../core/skills/native-runtime/codex-provider.mjs'
import { NATIVE_CAPTURE_FILE, listStages } from './audit-stage.mjs'
import { git, isCommitId, readJson, runDirsIn } from './audit-run.mjs'
import { STEPS, recordKnown } from './declined-steps.mjs'
import { readAuditJournal } from './dispatch-journal.mjs'

// The agent IDs of security-audit-flow.js whose name alone says the step.
const BY_LABEL = [[/^recon-(1[a-d])$/, m => STEPS.recon(m[1])], [/^synth-recon$/, () => STEPS.synthesis], [/^cf?\d+$/, () => STEPS.critic], [/^synth-mintf?\d+$/, () => STEPS.mint], [/^synth-cons$/, () => STEPS.consolidate]]

// What the agent was given, for the others: a hunter every unit of its assignment (which one was declined cannot be told), a verifier its candidate or record.
function assignedSteps(runDir, { label, invocationId }) {
  const stage = listStages(runDir).find(s => readJson(join(s.dir, NATIVE_CAPTURE_FILE))?.invocation_id === invocationId)
  const input = stage && readJson(join(stage.dir, 'input.json'))
  const mine = list => (Array.isArray(list) ? list.find(x => x.agent_id === label) : undefined)
  const hunter = mine(input?.hunters), candidate = mine(input?.candidates), item = mine(input?.items)
  if (hunter) return hunter.units.map(u => STEPS.unit(u.coverage_id))
  if (candidate) return [STEPS.validate(candidate.fingerprint)]
  if (item) return [item.kind === 'replacement' ? STEPS.replacement(item.fingerprint) : STEPS.verify(item.fingerprint)]
  throw new Error(`the declined agent ${label} is in no stage of the run`)
}
function stepsOf(runDir, input) {
  for (const [pattern, step] of BY_LABEL) { const m = pattern.exec(input.label); if (m) return [step(m)] }
  return assignedSteps(runDir, input)
}

// The steps Codex declined in the run at `runDir`.
function declinedIn(runDir) {
  return readAuditJournal(runDir).rows.filter(r => r.result?.code === CODEX_PROVIDER_CODES.PROVIDER_REFUSAL && r.input.selection?.provider === CODEX_PROVIDER).flatMap(r => stepsOf(runDir, r.input))
}

// Where a new audit would look now: the repository's own audit directory, this run's neighbours, and the runs `init` was given.
function otherRuns(runDir, target) {
  const common = git(target, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  const parents = [dirname(runDir), ...(common.ok ? [join(common.stdout.trim(), 'security-audit')] : [])]
  const paths = new Set([...(readJson(join(runDir, 'prior-runs.json')) ?? []).map(p => p.path), ...parents.flatMap(runDirsIn)])
  paths.delete(realpathSync(runDir))
  return [...paths]
}
// A run without a journal (a Claude run, or one that is gone) declined nothing, and one of another commit does not count. A run that does not say its commit cannot be ruled out.
function declinedElsewhere(path, commit) {
  if (lstatSync(join(path, 'native-dispatch'), { throwIfNoEntry: false }) === undefined) return []
  const its = readJson(join(path, 'run-metadata.json'))?.source_ref?.commit
  return isCommitId(its) && its !== commit ? [] : declinedIn(path)
}
/**
 * Brings declined.json up to date. This run's own journal must be readable: going on without it could send a declined step again. Another run's that is not is named and the audit
 * goes on, as a hunt does.
 */
export function projectDeclines(runDir) {
  const { source_ref: { commit }, target } = readJson(join(runDir, 'run-metadata.json'))
  const own = declinedIn(runDir), known = [], unreadable = []
  for (const run of otherRuns(runDir, target)) {
    try { known.push(...declinedElsewhere(run, commit)) } catch (e) { unreadable.push({ run, why: String(e?.code ?? e?.message ?? e).slice(0, 200) }) }
  }
  recordKnown(runDir, { provider: CODEX_PROVIDER, own, known, unreadable })
}
