// lens-providers.mjs - a split hunt: lenses assigned to providers by configuration before the hunt starts.
// The first leg hunts every routed lens except the assigned ones; a fill, run on the assigned provider, hunts
// those and saves a ledger of its own. review-status reads the two together.
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, writeSync } from 'node:fs'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { LENSES, PROVIDERS, declinedSteps } from '../../../../core/skills/findings/findings.mjs'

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
    if (!LENSES.includes(lens)) throw new Error(`${name}: ${JSON.stringify(lens)} is not a lens (${LENSES.join(', ')})`)
    if (!PROVIDERS.includes(to)) throw new Error(`${name}.${lens} must be ${PROVIDERS.join(' or ')}`)
  }
  return Object.fromEntries(Object.entries(value).filter(([, to]) => to !== provider))
}

// The lenses a `mode` hunt on `provider` leaves to another provider, and the note a repair hunt prints. A fill is a
// discover run, so only a discover hunt leaves lenses assigned; a propose or fix hunt runs every lens and says so.
export function huntAssignments(value, provider, mode) {
  const assigned = lensAssignments(value, provider)
  if (mode === 'discover' || !Object.keys(assigned).length) return { elsewhere: mode === 'discover' ? assigned : {}, note: null }
  return { elsewhere: {}, note: `bughuntLensProviders applies to discover hunts only; this ${mode} hunt runs every lens on ${provider}` }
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

// Once the owner has decided on a declined hunt, a split hunt never counts for that commit. The text to stop one with, or null.
export function wholeReviewStep(block, { head, base }) {
  return block?.reviewRequired ? "After the owner's decision on a declined hunt, only a full review by one provider counts. "
    + `Next step: from this checkout at ${head}, run the full hunt in Claude Code: /bughunt --base ${base}` : null
}
// The first of two checks: the lenses intake routed, before any model runs. The graph checks again after the impact map
// (bughunt-flow.js, wholeReview), which can add a lens.
export function assertWholeReview(wholeReview, elsewhere, routed) {
  const left = Object.fromEntries(Object.entries(elsewhere).filter(([lens]) => routed.includes(lens)))
  if (wholeReview && Object.keys(left).length) throw new Error(`${leftTo(left)}. ${wholeReview}`)
}

// One line per provider with lenses assigned in a finished hunt: the fill to run (all of that provider's lenses at
// once, from this checkout, at this merge-base), or that its fill is saved, or that one already started there and is
// never offered again. `started` lists fills recorded as started, as {head, provider, lenses}.
export function awaitingFill(ledger, stateDir, started = []) {
  if (!ledger || ledger.status !== 'done' || !ledger.target) return []
  const byProvider = new Map()
  for (const c of ledger.coverage || []) if (c && c.assignedTo) byProvider.set(c.assignedTo, [...(byProvider.get(c.assignedTo) || []), c.lens])
  const { head, mergeBase } = ledger.target
  return [...byProvider].map(([to, lenses]) => {
    const saved = fillLedgerPath(stateDir, head, to)
    if (existsSync(saved)) return `HUNT: ${lenses.join(',')} on ${to}: its fill is saved (${relative(stateDir, saved)}); review-status reads it with this hunt`
    const gone = lenses.filter(lens => started.some(s => s.head === head && s.provider === to && s.lenses.includes(lens)))
    if (gone.length) return `HUNT: ${gone.join(',')} already started on ${to} by a fill at this head and is not offered again; `
      + `${lenses.join(',')} stay not covered: a new hunt is the owner's decision`
    return `HUNT: awaiting ${lenses.join(',')} on ${to} (assigned by configuration before the hunt); key=${ledger.key} head=${head} `
      + `mergeBase=${mergeBase}; from this checkout, in ${to === 'claude' ? 'Claude Code' : 'Codex'}: /bughunt --fill ${lenses.join(',')} --base ${mergeBase}`
  })
}

// Every fill graph-input admitted, recorded before it runs (so one that stops or never launches still counts): one
// exclusive marker <head>-<provider>-<lens> in <git common dir>/bughunt/fill-attempts, shared by every key, never removed.
export const FILL_ATTEMPTS = 'fill-attempts'
const MARKER = new RegExp(`^([0-9a-f]{40}|[0-9a-f]{64})-(${PROVIDERS.join('|')})-(${LENSES.join('|')})$`)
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
      if (e.code === 'EEXIST') throw new Error(`${lens} was already started on ${provider} by a fill at this head; it is never started there again (a new hunt is the owner's decision)`)
      throw e
    }
    try { writeSync(fd, JSON.stringify({ key, at }) + '\n') } finally { closeSync(fd) }
  }
}

// Why a fill cannot start from the hunt saved in `ledger` (in `stateDir`), or null. It takes every lens assigned to
// its provider at once, at the hunt's head and merge-base, and never when saved or started there before (`attempts`).
export function fillableProblem(ledger, intake, fill, stateDir, attempts = []) {
  const { lenses, provider } = fill || {}
  if (!Array.isArray(lenses) || !lenses.length || !lenses.every(l => LENSES.includes(l)) || new Set(lenses).size !== lenses.length
    || !PROVIDERS.includes(provider)) return `a fill must name distinct lenses and a provider (${PROVIDERS.join(' or ')})`
  if (!(ledger.runs || []).length) return `no hunt is saved under ${ledger.key}; fill from the checkout and target the hunt ran on`
  // review-status never counts such a hunt, so a fill could not complete it. This also holds when the hunt saved its
  // decline after the caller read the refusal receipts.
  if (declinedSteps(ledger).length) return `the hunt it fills is incomplete: the provider declined ${declinedSteps(ledger).join(', ')}. A person decides`
  const t = ledger.target
  if (ledger.status !== 'done' || !t) return 'the hunt it fills did not finish'
  if (t.head !== intake.target.head) return 'the hunt it fills is at another head'
  if (t.mergeBase !== intake.target.mergeBase) return 'the hunt it fills is from another merge-base'
  const owed = (ledger.coverage || []).filter(c => c && c.assignedTo === provider).map(c => c.lens)
  if (!owed.length) return `no lens is assigned to ${provider} in the hunt it fills`
  if (owed.length !== lenses.length || !owed.every(l => lenses.includes(l))) return `a fill takes every lens assigned to ${provider} at once: ${owed.join(',')}`
  if (existsSync(fillLedgerPath(stateDir, t.head, provider))) return `a fill on ${provider} is already saved for this head`
  const gone = lenses.find(lens => attempts.some(a => a.head === t.head && a.provider === provider && a.lenses.includes(lens)))
  if (gone) return `${gone} was already started on ${provider} by a fill at this head; it is never started there again (a new hunt is the owner's decision)`
  return null
}
