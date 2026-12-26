// lens-providers.mjs - a split hunt: lenses assigned to providers by configuration before the hunt starts.
// The first leg hunts every routed lens except the assigned ones; a fill, run on the assigned provider, hunts
// those and saves a ledger of its own. review-status reads the two together.
import { join } from 'node:path'

const PROVIDERS = ['codex', 'claude']
// A commit id: SHA-1 (40 hex) or SHA-256 (64 hex) repositories.
const HEAD_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

// Where the fill for one head and provider saves its ledger: under the first leg's state dir, never as a key of
// its own. review-status discovers only <common>/bughunt/<key>/ledger.json, so a fill counts only beside its leg.
export function fillLedgerPath(stateDir, head, provider) {
  if (typeof head !== 'string' || !HEAD_SHA.test(head)) throw new Error('a fill needs the full commit id of the head it hunted')
  if (!PROVIDERS.includes(provider)) throw new Error(`a fill provider must be one of ${PROVIDERS.join(', ')}`)
  return join(stateDir, 'fills', `${head}-${provider}`, 'ledger.json')
}
