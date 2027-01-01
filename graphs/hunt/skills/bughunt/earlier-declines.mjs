// earlier-declines.mjs - the steps a provider already declined at one commit, read from the ledgers its hunts saved.
// Asked before a hunt prepares anything and by the native runner before its first step, so that a declined step is never sent to that provider again at the
// same commit. It is no state of the branch: another provider and another commit are not affected.
import { readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { LENSES, readRegularFile } from '../../../../core/skills/findings/findings.mjs'
import { nativeCommonDirectory } from './native-status.mjs'
import { baseRef } from './intake.mjs'
import { reviewStatus } from './review-status.mjs'

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

// Every hunt's ledgers: live, set aside by prepareHunt (ledger-<stamp>.json), and those of its fills.
// A folder that cannot be listed is passed to `skipped`, and the others are still read.
function ledgerFiles(common, skipped) {
  const list = path => {
    try { return readdirSync(path).sort() }
    catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') skipped(relative(common, path)); return [] }
  }
  const ledgersIn = dir => list(join(common, dir)).filter(name => /^ledger(?:-.+)?\.json$/.test(name)).map(name => `${dir}/${name}`)
  return list(join(common, 'bughunt')).map(key => `bughunt/${key}`)
    .flatMap(dir => [...ledgersIn(dir), ...list(join(common, dir, 'fills')).flatMap(fill => ledgersIn(`${dir}/fills/${fill}`))])
}

// {lenses, reproductions, unproven, stops, repairs, unreadable}. reproductions is the declined findings, each with the endpoint
// that declined it in declinedOn (undefined for the provider itself), or 'all' when a run ended
// before it saved the finding it was declined on, or a later commit's hunt moved that finding; endpoint then names the one that
// declined them, when it was one endpoint for all. stops are steps a hunt cannot go on without; repairs are steps of a repair
// hunt only. unproven is the findings, or 'all' as above, that `endpoint` was asked to test there and did not prove: a refusal in
// plain words looks like that. unreadable names what may hide a decline: the caller says so and goes on.
export function earlierDeclines(common, head, provider, endpoint = null) {
  const lenses = new Set(), findings = [], unproven = [], stops = new Set(), repairs = new Set(), unreadable = new Set()
  let unknownFinding = false, unknownUnproven = false
  const askedOn = new Set() // the endpoint those were declined on, or undefined for Codex
  const findingId = label => /^reproduce: (F[1-9][0-9]*)$/.exec(label)?.[1]
  // A later hunt that finds the bug again moves the finding to its own commit, so it no longer says where it was here.
  const findingAt = (id, run, ledger) => run.status === 'done' && Array.isArray(ledger.findings) ? ledger.findings.find(f => f?.finding_id === id && f.head === run.head) : undefined
  const note = (label, run, ledger, file) => {
    const text = typeof label === 'string' ? label : ''
    const lens = LENSES.find(name => text === `hunt: ${name}`), id = findingId(text)
    if (lens) return lenses.add(lens)
    if (id) {
      const found = findingAt(id, run, ledger)
      askedOn.add(run.endpoint)
      // Its artifact may be a later hunt's, so who declined it comes from the run that recorded it.
      return found ? findings.push(run.endpoint ? { ...found, declinedOn: run.endpoint } : found) : (unknownFinding = true)
    }
    if (/^(impact map$|skeptic: |referee: )/.test(text)) return stops.add(text)
    if (/^(repair|verify fix): /.test(text)) return repairs.add(text)
    return unreadable.add(file)
  }
  for (const file of ledgerFiles(common, path => unreadable.add(path))) {
    let ledger
    try { ledger = JSON.parse(readRegularFile(join(common, file))) } catch { ledger = null }
    if (!Array.isArray(ledger?.runs)) { unreadable.add(file); continue }
    for (const run of ledger.runs) {
      if (!isRecord(run) || (run.declined !== undefined && typeof run.head !== 'string')) { unreadable.add(file); continue }
      if (endpoint !== null && run.head === head && run.endpoint === endpoint && run.unproven !== undefined) {
        const ids = Array.isArray(run.unproven) ? run.unproven.map(findingId) : [undefined]
        if (ids.includes(undefined)) unreadable.add(file)
        for (const id of ids.filter(Boolean)) { const found = findingAt(id, run, ledger); if (found) unproven.push(found); else unknownUnproven = true }
      }
      // Only the native Codex runner records a decline, so a run that names no provider ran there.
      if (run.declined === undefined || run.head !== head || (run.fill?.provider ?? 'codex') !== provider) continue
      if (!Array.isArray(run.declined)) { unreadable.add(file); continue }
      for (const label of run.declined) note(label, run, ledger, file)
    }
  }
  return { lenses: [...lenses], reproductions: unknownFinding ? 'all' : findings, unproven: unknownUnproven ? 'all' : unproven,
    endpoint: unknownFinding && askedOn.size === 1 ? [...askedOn][0] : undefined, stops: [...stops], repairs: [...repairs], unreadable: [...unreadable] }
}

// Why a hunt is not started on `provider` at this commit, and who may take it; null when it may start. A declined lens or
// reproduction is only a gap, so it stops no hunt; a declined repair stops only another repair hunt.
export function declinedStart(earlier, mode, head, provider) {
  const steps = [...earlier.stops, ...(mode === 'discover' ? [] : earlier.repairs)]
  return steps.length ? `${provider} already declined ${steps.join(', ')} at ${head.slice(0, 12)}, so a hunt is not started on it again there. `
    + 'It is open to any other provider, whose hunt may start at once.' : null
}

// The same answer for a caller that has not prepared anything yet: preparing a hunt sets the saved review aside.
export const refusedStart = (repo, head, provider, mode) =>
  declinedStart(earlierDeclines(nativeCommonDirectory(repo), head, provider), mode, head, provider)

// What a driver asks before it prepares a repair hunt on `provider` at `head`, for a pull request into `base`:
//   passed   `provider` declined a step there, a lens included, and a finished hunt passes: use it, start none
//   refused  why no hunt may start on `provider` there, and why no pass was found; else null
// The base is the one intake would take. When the lookup itself fails, a pass may be there, so nothing is started over it.
export function beforeRepairHunt({ repo, head, provider, base, log = () => {} }) {
  const earlier = earlierDeclines(nativeCommonDirectory(repo), head, provider)
  if (![earlier.lenses, earlier.reproductions, earlier.stops, earlier.repairs].some(steps => steps.length)) return { passed: false, refused: null }
  const at = head.slice(0, 12)
  let review
  try { review = reviewStatus(repo, head, { base: baseRef(repo, base) }) }
  catch (e) { return { passed: false, refused: `${provider} declined a step at ${at}, and whether another hunt passed there cannot be read: ${e.message}.` } }
  if (review.hunted && review.disposition === 'pass') return { passed: true, refused: null }
  const why = `No passing hunt to use at ${at}: ${review.hunted ? `the one there is ${review.disposition} (${review.because.join(', ')})` : review.reason}.`
  const refused = declinedStart(earlier, 'fix', head, provider)
  if (!refused) log(`bug hunt: ${why}`)
  return { passed: false, refused: refused && `${refused} ${why}` }
}

// What to do after a repair hunt that did not finish: `again` (how to start it once more), unless `provider` declined a
// step that hunt cannot go on without.
export const afterUnfinishedHunt = (repo, head, provider, again) =>
  refusedStart(repo, head, provider, 'fix') ?? again
