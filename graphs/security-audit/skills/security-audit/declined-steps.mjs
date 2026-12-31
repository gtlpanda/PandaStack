// declined-steps.mjs - what a provider declined to do for this audit, and what the run went without because of it.
//
// A declined step is never sent again to the provider that declined it at the same commit: not in a retry, not on resume, not by a new audit. The record of a decline is the
// dispatch journal of the run it happened in; native-declines.mjs copies what the journals of the runs it trusts say into declined.json, and the planners and appliers read only that file. A run
// without a journal (a Claude run) has no such file, so nothing another provider declined holds it back.
//
// declined.json: { version: 1, provider, known: [step], gaps: [step], unreadable: [{ run, why }] }. `known` is every step the provider declined at this commit; `gaps` are the ones
// this run goes without: every step declined in it, and each it needed that another run saw declined. The report names them, and they keep the run from being complete; `unreadable` are other runs whose journal could not be read.
// One that had paid for no agent then is marked `starting: true`: it looks like a damaged run until its journal is written, so it is only named until the next look.
import { join } from 'node:path'
import { endingReason, markIncomplete, readJson, refuse, writeJson } from './audit-run.mjs'

export const DECLINED_FILE = 'declined.json'
export const PROVIDER_DECLINED = 'provider_declined'   // PandaStack's own incomplete_reason
// A step's name: one of these, or a kind and what it was for (a researcher's area, a unit's coverage_id, a candidate's or a record's fingerprint).
export const STEPS = Object.freeze({
  synthesis: 'synthesis', critic: 'critic', mint: 'mint', consolidate: 'consolidate',
  recon: area => `recon:${area}`, unit: id => `unit:${id}`, validate: fp => `validate:${fp}`, verify: fp => `verify:${fp}`, replacement: fp => `replacement:${fp}`,
})
const isObj = v => typeof v === 'object' && v !== null && !Array.isArray(v)
const isText = v => typeof v === 'string' && v !== ''
const texts = v => Array.isArray(v) && v.every(isText)

// Why the run is incomplete, or will be when it ends, or null: the reason it has, and with none a step the provider declined, which is a gap. `next` must not ask this: such a gap stops no hunt.
export const reasonToEnd = (meta, declined) => endingReason(meta) ?? (meta.run_status === 'in_progress' && declined?.gaps.length ? PROVIDER_DECLINED : null)
// What the run knows, or null for a run with no file. A file that is not what this module wrote is refused: guessing could send a declined step again.
export function readDeclined(runDir) {
  const d = readJson(join(runDir, DECLINED_FILE))
  if (d === undefined) return null
  const ok = isObj(d) && d.version === 1 && isText(d.provider) && texts(d.known) && texts(d.gaps) && Array.isArray(d.unreadable) && d.unreadable.every(u => isObj(u) && isText(u.run) && isText(u.why))
  return ok ? d : refuse(`${DECLINED_FILE} is not what the audit wrote: this run cannot go on, because a step could be sent again; start a new audit`)
}
export const isDeclined = (runDir, step) => readDeclined(runDir)?.known.includes(step) ?? false
export const declinedBy = runDir => `declined by ${readDeclined(runDir)?.provider ?? 'the provider'}`

const union = (a, b) => [...new Set([...a, ...b])]
/** Adds what the journals say: { provider, own, known, unreadable }, `own` being what was declined in this run, which it goes without whatever happens next. Nothing is ever taken back, but for a
 * run that was only starting: whether that one can be read is asked again each time. */
export function recordKnown(runDir, { provider, own, known, unreadable }) {
  const had = readDeclined(runDir) ?? { version: 1, provider, known: [], gaps: [], unreadable: [] }
  const still = had.unreadable.filter(u => u.starting !== true), seen = new Set(still.map(u => u.run))
  writeJson(join(runDir, DECLINED_FILE), { ...had, known: union(had.known, [...own, ...known]), gaps: union(had.gaps, own), unreadable: [...still, ...unreadable.filter(u => !seen.has(u.run))] })
}
/** The run goes without these declined steps. Returns the reason to give wherever one is missed: "declined by <provider>". */
export function leaveOut(runDir, steps) {
  const had = readDeclined(runDir)
  if (steps.length) writeJson(join(runDir, DECLINED_FILE), { ...had, gaps: union(had.gaps, steps) })
  return declinedBy(runDir)
}
/** The same once hunting is over, or when it ends here: the run will end incomplete, and what it has is still validated. During the hunt this would stop it, so finishRun counts those gaps. */
export function endWithout(runDir, steps) {
  const why = leaveOut(runDir, steps)
  if (steps.length) markIncomplete(runDir, PROVIDER_DECLINED)
  return why
}
/**
 * Of `waiting`, in the order it would be sent, what was declined and the budget would have paid for: one agent each for `fundable` of them, and one that is left out pays for the next. The rest is
 * for the budget to decide, so a declined step that would not have been sent anyway is no gap.
 */
export function declinedWithin(runDir, waiting, fundable, stepOf) {
  const known = new Set(readDeclined(runDir)?.known), out = []
  let paid = 0
  for (const w of waiting) {
    if (paid >= fundable) break
    if (known.has(stepOf(w))) out.push(w)
    else paid += 1
  }
  return out
}
/**
 * Marks the run for what it has lost, each `{ step, reason }` for its own reason: a declined one is a gap, any other its reason to be incomplete. Told from the saved entries, not from what is
 * known by now of a step, and harmless to repeat: a planner calls it first, because the step before it can have been cut off between saving a loss and marking the run for it.
 */
export function markLost(runDir, lost) {
  const why = declinedBy(runDir), declined = lost.filter(l => l.reason === why)
  endWithout(runDir, declined.map(l => l.step))
  for (const l of lost) if (!declined.includes(l)) markIncomplete(runDir, l.reason)
}
