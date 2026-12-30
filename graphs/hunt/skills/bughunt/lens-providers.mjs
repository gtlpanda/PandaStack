// lens-providers.mjs - a split hunt: lenses assigned to providers by configuration before the hunt starts.
// The first leg hunts every routed lens except the assigned ones; a fill, run on the assigned provider, hunts
// those and saves a ledger of its own. review-status reads the two together.
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, writeSync } from 'node:fs'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { LENSES, PROVIDERS, declinedBy, readLedger, takerOf } from '../../../../core/skills/findings/findings.mjs'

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

// Whether /bughunt is installed on this machine for `provider`, so that it can take a lens another provider declined.
const SKILL_DIRS = {
  claude: env => env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, 'skills') : join(env.HOME || '', '.claude', 'skills'),
  codex: env => env.PANDASTACK_CODEX_SKILLS_DIR || join(env.HOME || '', '.agents', 'skills'),
}
export const huntInstalled = (provider, env = process.env) => existsSync(join(SKILL_DIRS[provider](env), 'bughunt', 'SKILL.md'))

const sameLenses = (a, b) => a.length === b.length && a.every(lens => b.includes(lens))
// The lenses a saved fill hunted, or null when its ledger cannot say; review-status then gives the reason.
function hunted(path, key) {
  try { return readLedger(path, key).fill?.lenses ?? null } catch { return null }
}

// One line per provider that may take lenses a finished hunt left open (takerOf): the fill to run (all of them at once,
// from this checkout, at this merge-base), or that its fill is saved, or that the saved one hunted other lenses (so it
// does not count for these), or that one already started there and is never offered again. Any session may run it. A declined lens is open to any other provider, so one is named only when
// `installed` says it is there; a lens assigned by configuration names its provider. `started` lists fills recorded as
// started, as {head, provider, lenses}.
export function awaitingFill(ledger, stateDir, started = [], installed = huntInstalled) {
  if (!ledger || ledger.status !== 'done' || !ledger.target) return []
  const byProvider = new Map()
  for (const c of ledger.coverage || []) if (takerOf(c)) byProvider.set(takerOf(c), [...(byProvider.get(takerOf(c)) || []), c])
  const { head, mergeBase } = ledger.target
  return [...byProvider].map(([to, rows]) => {
    const lenses = rows.map(c => c.lens), assigned = rows.some(c => c.assignedTo)
    const saved = fillLedgerPath(stateDir, head, to)
    const filled = existsSync(saved) ? hunted(saved, ledger.key) : null
    if (filled && !sameLenses(filled, lenses)) return `HUNT: ${lenses.join(',')} stay not covered: the fill on ${to} at this head `
      + `(${relative(stateDir, saved)}) hunted ${filled.join(',')}, and there is one fill per head; a new full hunt can cover them`
    if (existsSync(saved)) return `HUNT: ${lenses.join(',')} on ${to}: its fill is saved (${relative(stateDir, saved)}); review-status reads it with this hunt`
    const gone = lenses.filter(lens => started.some(s => s.head === head && s.provider === to && s.lenses.includes(lens)))
    if (gone.length) return `HUNT: ${gone.join(',')} already started on ${to} by a fill at this head and is not offered again; `
      + `${lenses.join(',')} stay not covered until a new full hunt covers them`
    const declined = rows.filter(c => !c.assignedTo)
    const why = [assigned ? 'assigned by configuration before the hunt' : null,
      declined.length ? `${declined.map(c => c.lens).join(',')} declined by ${declinedBy(declined[0])}` : null].filter(Boolean).join('; ')
    if (!assigned && !installed(to)) return `HUNT: ${lenses.join(',')} not covered (${why}); open to any other provider, and /bughunt is installed for none here`
    return `HUNT: awaiting ${lenses.join(',')} on ${to} (${why}); key=${ledger.key} head=${head} `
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
      if (e.code === 'EEXIST') throw new Error(`${lens} was already started on ${provider} by a fill at this head; it is never started there again; a new full hunt can cover it`)
      throw e
    }
    try { writeSync(fd, JSON.stringify({ key, at }) + '\n') } finally { closeSync(fd) }
  }
}

// Why a fill cannot start from the hunt saved in `ledger` (in `stateDir`), or null. It takes every lens open to
// its provider (takerOf) at once, at the hunt's head and merge-base, and never when saved or started there before (`attempts`).
export function fillableProblem(ledger, intake, fill, stateDir, attempts = []) {
  const { lenses, provider } = fill || {}
  if (!Array.isArray(lenses) || !lenses.length || !lenses.every(l => LENSES.includes(l)) || new Set(lenses).size !== lenses.length
    || !PROVIDERS.includes(provider)) return `a fill must name distinct lenses and a provider (${PROVIDERS.join(' or ')})`
  if (!(ledger.runs || []).length) return `no hunt is saved under ${ledger.key}; fill from the checkout and target the hunt ran on`
  const t = ledger.target
  if (ledger.status !== 'done' || !t) return 'the hunt it fills did not finish'
  if (t.head !== intake.target.head) return 'the hunt it fills is at another head'
  if (t.mergeBase !== intake.target.mergeBase) return 'the hunt it fills is from another merge-base'
  const owed = (ledger.coverage || []).filter(c => takerOf(c) === provider).map(c => c.lens)
  if (!owed.length) return `no lens is open to ${provider} in the hunt it fills`
  if (owed.length !== lenses.length || !owed.every(l => lenses.includes(l))) return `a fill takes every lens open to ${provider} at once: ${owed.join(',')}`
  if (existsSync(fillLedgerPath(stateDir, t.head, provider))) return `a fill on ${provider} is already saved for this head`
  const gone = lenses.find(lens => attempts.some(a => a.head === t.head && a.provider === provider && a.lenses.includes(lens)))
  if (gone) return `${gone} was already started on ${provider} by a fill at this head; it is never started there again; a new full hunt can cover it`
  return null
}
