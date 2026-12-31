// lens-providers.mjs - a split hunt: lenses, and the step that tests the confirmed findings ("reproduce"), assigned to
// providers by configuration before the hunt starts. The first leg runs everything else; a fill, run on the assigned
// provider, does those and saves a ledger of its own. review-status reads the two together.
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, writeSync } from 'node:fs'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { FILL_STEPS, LENSES, PROVIDERS, REPRODUCE, SEVERITIES, declinedBy, readLedger, sameFinding, takerOf, testTakerOf } from '../../../../core/skills/findings/findings.mjs'
import { verdictOf } from './evidence.mjs'

// A commit id: SHA-1 (40 hex) or SHA-256 (64 hex) repositories.
const HEAD_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

// Where the fill for one head and provider saves its ledger: under the first leg's state dir, never as a key of
// its own. review-status discovers only <common>/bughunt/<key>/ledger.json, so a fill counts only beside its leg.
export function fillLedgerPath(stateDir, head, provider) {
  if (typeof head !== 'string' || !HEAD_SHA.test(head)) throw new Error('a fill needs the full commit id of the head it hunted')
  if (!PROVIDERS.includes(provider)) throw new Error(`a fill provider must be one of ${PROVIDERS.join(', ')}`)
  return join(stateDir, 'fills', `${head}-${provider}`, 'ledger.json')
}

// The lenses `provider` must leave to another provider, from autobuild.json "bughuntLensProviders"
// (e.g. {"security": "claude"}), as {lens: provider}. Throws on any malformed value; `name` says whose value it is.
export function lensAssignments(value, provider, name = 'bughuntLensProviders') {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error(`${name} must map lens names to ${PROVIDERS.join(' or ')}`)
  for (const [lens, to] of Object.entries(value)) {
    if (!FILL_STEPS.includes(lens)) throw new Error(`${name}: ${JSON.stringify(lens)} is not a lens (${LENSES.join(', ')}) or "${REPRODUCE}"`)
    if (!PROVIDERS.includes(to)) throw new Error(`${name}.${lens} must be ${PROVIDERS.join(' or ')}`)
  }
  return Object.fromEntries(Object.entries(value).filter(([, to]) => to !== provider))
}

// The lenses a `mode` hunt on `provider` leaves to another provider, and the note a repair hunt prints. A fill is a
// discover run, so only a discover hunt leaves lenses assigned; a propose or fix hunt runs every lens and says so.
export function huntAssignments(value, provider, mode) {
  const assigned = lensAssignments(value, provider)
  if (mode === 'discover' || !Object.keys(assigned).length) return { elsewhere: mode === 'discover' ? assigned : {}, note: null }
  return { elsewhere: {}, note: `bughuntLensProviders applies to discover hunts only; this ${mode} hunt runs every lens${assigned[REPRODUCE] ? ' and writes its own tests' : ''} on ${provider}` }
}

// The owner's assignments for every repository on this machine, exactly {"lensProviders": {"security": "claude"}}.
export const OWNER_FILE = '.config/pandastack/hunt.json'
const OWNER_MAX_BYTES = 4096
// Nothing at that path. A link to nothing is something: the owner meant a file to be there.
function absent(file) {
  try { lstatSync(file); return false } catch (e) { return e.code === 'ENOENT' || e.code === 'ENOTDIR' }
}
// The text of the one file opened here, so a file that replaces it meanwhile is neither read nor measured by mistake.
function readOwnerFile(file) {
  // Non-blocking, so opening a named pipe returns at once instead of waiting for a writer.
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const buffer = Buffer.alloc(OWNER_MAX_BYTES + 1)
    let size = 0, got
    if (fstatSync(fd).isFile()) while (size < buffer.length && (got = readSync(fd, buffer, size, buffer.length - size, null)) > 0) size += got
    else size = buffer.length
    if (size > OWNER_MAX_BYTES) throw new Error(`not a regular file of at most ${OWNER_MAX_BYTES} bytes`)
    return buffer.toString('utf8', 0, size)
  } finally { closeSync(fd) }
}
// JSON text with no spaces between tokens and every string spelled one way, so only a repeated key differs from its value.
const canonical = text => text.replace(/"(?:[^"\\]|\\.)*"|[ \t\r\n]+/g, token => token[0] === '"' ? JSON.stringify(JSON.parse(token)) : '')

// {file, value}, or null when there is no file. Anything else there throws: a hunt never guesses what the owner meant.
function ownerLensProviders(home) {
  if (typeof home !== 'string' || !isAbsolute(home)) return null
  const file = join(home, OWNER_FILE)
  let text
  try { text = readOwnerFile(file) } catch (e) {
    if (absent(file)) return null
    throw new Error(`cannot read ${file}: ${e.message}`)
  }
  let value
  try { value = JSON.parse(text) } catch { value = null }
  // Compared as text too: JSON.parse keeps the last of two repeated keys and would hide the conflict.
  const keys = value && typeof value === 'object' ? Object.keys(value) : []
  if (keys.length !== 1 || !value.lensProviders || JSON.stringify(value) !== canonical(text)) {
    throw new Error(`${file} must be exactly {"lensProviders": {"<lens>": "${PROVIDERS.join('" or "')}"}}`)
  }
  return { file, value: value.lensProviders }
}

// huntAssignments with the owner's file as the default: read once, before a discover hunt, and only when the
// repository sets nothing (`own` undefined). `env` is this process's environment, never the project's env.vars.
export function chooseAssignments(own, { env, provider, mode }) {
  const owner = own === undefined && mode === 'discover' ? ownerLensProviders(env.HOME) : null
  if (!owner) return huntAssignments(own, provider, mode)
  const elsewhere = lensAssignments(owner.value, provider, `${owner.file}: lensProviders`)
  const lenses = leftTo(elsewhere)
  return { elsewhere, note: lenses ? `${lenses} when the change needs it, set in ${owner.file} (this repository sets no bughuntLensProviders)` : null }
}
const leftTo = elsewhere => Object.entries(elsewhere).map(([lens, to]) => `${lens} is left to ${to}`).join(', ')

// Whether /bughunt is installed on this machine for `provider`, so that it can take a lens another provider declined.
const SKILL_DIRS = {
  claude: env => env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, 'skills') : join(env.HOME || '', '.claude', 'skills'),
  codex: env => env.PANDASTACK_CODEX_SKILLS_DIR || join(env.HOME || '', '.agents', 'skills'),
}
export const huntInstalled = (provider, env = process.env) => existsSync(join(SKILL_DIRS[provider](env), 'bughunt', 'SKILL.md'))

// The findings of the hunt in `ledger` whose test `provider` may write (testTakerOf).
export const openFindings = (ledger, provider) =>
  (ledger.findings || []).filter(f => f?.head === ledger.target?.head && testTakerOf(f) === provider)
// What each provider may take, as {provider: rows}: the open lenses' coverage rows, and one row for all open tests. Without
// `tests` (this machine cannot run one) only the lenses.
function openRows(ledger, tests = true) {
  const rows = {}
  const add = (provider, row) => { (rows[provider] ??= []).push(row) }
  for (const c of ledger.coverage || []) if (takerOf(c)) add(takerOf(c), c)
  if (tests) for (const provider of PROVIDERS) {
    const findings = openFindings(ledger, provider)
    if (!findings.length) continue
    const assigned = findings.some(f => f.reproduction_artifact.assignedTo === provider)
    add(provider, { lens: REPRODUCE, status: 'not_covered', findings: findings.map(f => f.finding_id),
      ...(assigned ? { assignedTo: provider } : { decliners: [...new Set(findings.map(f => f.reproduction_artifact).map(t => t.endpoint ? `the endpoint ${t.endpoint}` : t.declinedBy))] }) })
  }
  return rows
}

// What a finding claims. Who reported it, what its test showed and its repair are no part of that, and may change later.
const CLAIM_FIELDS = ['head', 'file_path', 'line_range', 'bug_category', 'severity', 'title', 'description', 'failure_scenario', 'expected_behavior', 'actual_behavior', 'evidence', 'also_reported_as']
const sameClaim = (a, b) => CLAIM_FIELDS.every(key => isDeepStrictEqual(a[key], b[key]))
// Whether the runs recorded with a finding, judged again here, give the status it has. A test that fails at the
// merge-base too leaves it reproduced when the change wrote those lines (findings.mjs reconcile).
const STATUS_FROM = { REPRODUCED: ['reproduced'], PREEXISTING: ['preexisting', 'reproduced'], NOT_REPRODUCED: ['not_reproduced'] }
function provenByRuns(f, { head, mergeBase }) {
  const run = (arm, sha) => f.test_results.find(r => r?.kind === 'repro' && r.arm === arm && r.sha === sha)
  const atHead = run('head', head)
  if (!atHead) return false
  const [verdict] = verdictOf(atHead, run('merge-base', mergeBase))
  return f.reproduction_artifact?.verdict === verdict && (STATUS_FROM[verdict] ?? []).includes(f.verification_status)
}
const EVIDENCE_FIELDS = ['verification_status', 'confidence', 'reproduction_artifact', 'test_results']
// Why the tests of `fill` say nothing for the hunt in `ledger`, or null: it must have finished, at the hunt's head and merge-base.
function settlesNothing(ledger, fill) {
  if (fill.status !== 'done' || fill.runs.at(-1)?.status !== 'done') return 'did not finish'
  if (fill.target?.head !== ledger.target.head) return 'is at another head'
  return ledger.target.mergeBase && fill.target.mergeBase === ledger.target.mergeBase ? null : 'is from another merge-base'
}
// The finding among `findings`, the hunt's, that `copy` of a saved fill was given for: the same id and the very same claim. An
// id alone says nothing: a later hunt may have raised the finding, or started its ids again and given this one to another bug.
const givenFor = (findings, fill, copy) => ((fill.fill?.owed ?? []).includes(copy.finding_id)
  ? findings.find(f => f.finding_id === copy.finding_id && sameClaim(f, copy)) : undefined)
// What a saved fill counts for next to the hunt's findings. What it PROVED never loses weight; what it only carried, a copy of
// a finding it was given (`owed`), never adds any. Two steps, for all fills in this order, so that no proof is measured
// against a finding that another test then takes away.
// 1. {hunt finding id: that finding with the fill's evidence}: the same claim, and the fill's own runs prove its status.
export function settledByFill(ledger, fill, provider) {
  const open = openFindings(ledger, provider)
  const settled = new Map()
  if (settlesNothing(ledger, fill)) return settled
  for (const copy of fill.findings) {
    const mine = givenFor(open, fill, copy)
    if (mine && provenByRuns(copy, ledger.target)) settled.set(mine.finding_id, { ...mine, ...Object.fromEntries(EVIDENCE_FIELDS.map(key => [key, copy[key]])) })
  }
  return settled
}
// Whether `f` is the very claim of `copy`, or that claim after the bug was reported again at the same head: mergeFindings then
// raises its severity and adds evidence and titles.
const ADDED_TO = ['severity', 'evidence', 'also_reported_as']
const asSevere = (f, copy) => SEVERITIES.indexOf(f.severity) <= SEVERITIES.indexOf(copy.severity)
const holdsAll = (list = [], part = []) => part.every(item => list.some(x => isDeepStrictEqual(x, item)))
const claimOrMore = (f, copy) => CLAIM_FIELDS.every(key => ADDED_TO.includes(key) || isDeepStrictEqual(f[key], copy[key]))
  && asSevere(f, copy) && holdsAll(f.evidence, copy.evidence) && holdsAll(f.also_reported_as, copy.also_reported_as)
// 2. The fill's findings that count on top of `findings`, the hunt's after step 1: its own, and a copy it reproduced, unless
//    the hunt still has that very claim, or one like it that is at least as severe and not repaired (that repair was checked
//    against another claim's test).
export function addedByFill(findings, fill) {
  const owed = fill.fill?.owed ?? []
  const covers = (f, copy) => claimOrMore(f, copy) || (f.fix_status !== 'verified' && asSevere(f, copy) && sameFinding(f, copy))
  const stands = (f, copy) => !f.stale && ['confirmed', 'reproduced'].includes(f.verification_status) && covers(f, copy)
  return fill.findings.filter(copy => !owed.includes(copy.finding_id)
    || (copy.verification_status === 'reproduced' && !findings.some(f => stands(f, copy))))
}

// Who declined an open row, for a reader; the tests of several findings may have been declined by Codex and by a named endpoint.
const decliner = row => row.decliners?.join(' and ') ?? declinedBy(row)
const sameLenses = (a, b) => a.length === b.length && a.every(lens => b.includes(lens))
const lensesOf = steps => steps.filter(step => step !== REPRODUCE)
// What a saved fill took of the hunt in `ledger`, as {lenses, owed, unusable: settlesNothing}, or null when its ledger cannot say; review-status then gives
// the reason. `owed` lists only findings it still stands for (givenFor), as step 1 settles no other.
function taken(path, ledger) {
  try {
    const saved = readLedger(path, ledger.key), { fill } = saved
    const owed = saved.findings.filter(copy => givenFor(ledger.findings, saved, copy)).map(copy => copy.finding_id)
    return fill ? { lenses: lensesOf(fill.lenses), owed, unusable: settlesNothing(ledger, saved) } : null
  } catch { return null }
}

// One line per provider that may take lenses or tests a finished hunt left open (openRows): the fill to run (all of them at once,
// from this checkout, at this merge-base), or that its fill is saved, or that the saved one hunted other lenses (so it
// does not count for these), or that one already started there and is never offered again. Any session may run it. A declined lens is open to any other provider, so one is named only when
// `installed` says it is there; a lens assigned by configuration names its provider. `started` lists fills recorded as
// started, as {head, provider, lenses}.
export function awaitingFill(ledger, stateDir, started = [], installed = huntInstalled) {
  if (!ledger || ledger.status !== 'done' || !ledger.target) return []
  const { head, mergeBase } = ledger.target
  return Object.entries(openRows(ledger)).map(([to, rows]) => {
    const tests = rows.find(c => c.lens === REPRODUCE)?.findings ?? []
    const lenses = rows.map(c => c.lens), assigned = rows.some(c => c.assignedTo)
    const saved = fillLedgerPath(stateDir, head, to)
    const filled = existsSync(saved) ? taken(saved, ledger) : null
    // With only tests open, the lenses the fill hunted do not matter: review-status asks for them only when a lens is open.
    const left = lensesOf(lenses), otherLenses = filled && left.length > 0 && !sameLenses(filled.lenses, left)
    if (filled?.unusable && tests.length && !otherLenses) return `HUNT: ${left.length ? `${left.join(',')} not covered and ` : ''}${tests.join(',')} without a test: the fill on ${to} at this head `
      + `(${relative(stateDir, saved)}) ${filled.unusable}, and there is one fill per head`
    const took = filled && [...filled.lenses, ...filled.owed].join(',')
    const late = filled ? tests.filter(id => !filled.owed.includes(id)) : []
    if (late.length && !otherLenses) return `HUNT: ${late.join(',')} without a test: the fill on ${to} at this head `
      + `(${relative(stateDir, saved)}) took ${took ? `${took} only` : 'no test of a finding as it is now'}, and there is one fill per head; review-status reads what it took`
    if (otherLenses) return `HUNT: ${lenses.join(',')} stay not covered: the fill on ${to} at this head `
      + `(${relative(stateDir, saved)}) hunted ${filled.lenses.join(',') || 'no lens'}, and there is one fill per head; a new full hunt can cover them`
    if (existsSync(saved)) return `HUNT: ${lenses.join(',')} on ${to}: its fill is saved (${relative(stateDir, saved)}); review-status reads it with this hunt`
    const gone = lenses.filter(lens => started.some(s => s.head === head && s.provider === to && s.lenses.includes(lens)))
    if (gone.length) return `HUNT: ${gone.join(',')} already started on ${to} by a fill at this head and is not offered again; `
      + `${lenses.join(',')} stay not covered until a new full hunt covers them`
    const declined = rows.filter(c => !c.assignedTo)
    const why = [assigned ? 'assigned by configuration before the hunt' : null,
      ...[...new Set(declined.map(decliner))].map(who => `${declined.filter(c => decliner(c) === who).map(c => c.lens).join(',')} declined by ${who}`),
      tests.length ? `tests: ${tests.join(',')}` : null].filter(Boolean).join('; ')
    if (!assigned && !installed(to)) return `HUNT: ${lenses.join(',')} not covered (${why}); open to any other provider, and /bughunt is installed for none here`
    return `HUNT: awaiting ${lenses.join(',')} on ${to} (${why}); key=${ledger.key} head=${head} `
      + `mergeBase=${mergeBase}; from this checkout, in ${to === 'claude' ? 'Claude Code' : 'Codex'}: /bughunt --fill ${lenses.join(',')} --base ${mergeBase}`
  })
}

// Every fill graph-input admitted, recorded before it runs (so one that stops or never launches still counts): one
// exclusive marker <head>-<provider>-<lens> in <git common dir>/bughunt/fill-attempts, shared by every key, never removed.
export const FILL_ATTEMPTS = 'fill-attempts'
const MARKER = new RegExp(`^([0-9a-f]{40}|[0-9a-f]{64})-(${PROVIDERS.join('|')})-(${FILL_STEPS.join('|')})$`)
const markerDir = stateDir => join(dirname(realpathSync(stateDir)), FILL_ATTEMPTS)
export function readFillAttempts(stateDir) {
  const dir = markerDir(stateDir)
  if (!existsSync(dir)) return []
  return readdirSync(dir).map(name => {
    const m = MARKER.exec(name)
    if (!m) throw new Error(`${join(dir, name)} is not a fill record; the fill record must not be edited`)
    return { head: m[1], provider: m[2], lenses: [m[3]] }
  })
}
// Throws, naming the lens, when a marker already exists: two fills racing for one lens cannot both start.
export function recordFillAttempt(stateDir, { head, provider, lenses, key, at }) {
  const dir = markerDir(stateDir)
  mkdirSync(dir, { recursive: true })
  for (const lens of lenses) {
    let fd
    try { fd = openSync(join(dir, `${head}-${provider}-${lens}`), 'wx') } catch (e) {
      if (e.code === 'EEXIST') throw new Error(`${lens} was already started on ${provider} by a fill at this head; it is never started there again; a new full hunt can cover it`)
      throw e
    }
    try { writeSync(fd, JSON.stringify({ key, at }) + '\n') } finally { closeSync(fd) }
  }
}

// Why a fill cannot start from the hunt saved in `ledger` (in `stateDir`), or null. It takes every lens and test open to
// its provider (openRows) at once, at the hunt's head and merge-base, and never when saved or started there before (`attempts`).
// noTests says why this machine cannot run a test: a fill here takes the lenses alone.
export function fillableProblem(ledger, intake, fill, stateDir, attempts = [], noTests = null) {
  const { lenses, provider } = fill || {}
  if (!Array.isArray(lenses) || !lenses.length || !lenses.every(l => FILL_STEPS.includes(l)) || new Set(lenses).size !== lenses.length
    || !PROVIDERS.includes(provider)) return `a fill must name distinct lenses and a provider (${PROVIDERS.join(' or ')})`
  if (!(ledger.runs || []).length) return `no hunt is saved under ${ledger.key}; fill from the checkout and target the hunt ran on`
  const t = ledger.target
  if (ledger.status !== 'done' || !t) return 'the hunt it fills did not finish'
  if (t.head !== intake.target.head) return 'the hunt it fills is at another head'
  if (t.mergeBase !== intake.target.mergeBase) return 'the hunt it fills is from another merge-base'
  if (noTests && lenses.includes(REPRODUCE)) return `it cannot run tests here: ${noTests}`
  const owed = (openRows(ledger, !noTests)[provider] || []).map(c => c.lens)
  if (!owed.length) return `no lens is open to ${provider} in the hunt it fills`
  if (owed.length !== lenses.length || !owed.every(l => lenses.includes(l))) return `a fill takes every lens open to ${provider} at once: ${owed.join(',')}`
  if (existsSync(fillLedgerPath(stateDir, t.head, provider))) return `a fill on ${provider} is already saved for this head`
  const gone = lenses.find(lens => attempts.some(a => a.head === t.head && a.provider === provider && a.lenses.includes(lens)))
  if (gone) return `${gone} was already started on ${provider} by a fill at this head; it is never started there again; a new full hunt can cover it`
  return null
}
