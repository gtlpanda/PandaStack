// lens-providers.mjs - a split hunt: lenses assigned to providers by configuration before the hunt starts.
// The first leg hunts every routed lens except the assigned ones; a fill, run on the assigned provider, hunts
// those and saves a ledger of its own. review-status reads the two together.
import { existsSync } from 'node:fs'
import { join, relative } from 'node:path'
import { LENSES, PROVIDERS } from '../../../../core/skills/findings/findings.mjs'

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
// (e.g. {"security": "claude"}), as {lens: provider}. Throws on any malformed value.
export function lensAssignments(value, provider) {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error(`bughuntLensProviders must map lens names to ${PROVIDERS.join(' or ')}`)
  for (const [lens, to] of Object.entries(value)) {
    if (!LENSES.includes(lens)) throw new Error(`bughuntLensProviders: ${JSON.stringify(lens)} is not a lens (${LENSES.join(', ')})`)
    if (!PROVIDERS.includes(to)) throw new Error(`bughuntLensProviders.${lens} must be ${PROVIDERS.join(' or ')}`)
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
