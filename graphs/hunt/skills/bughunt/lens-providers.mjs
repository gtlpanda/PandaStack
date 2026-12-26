// A split hunt's configuration: which provider runs a lens, chosen before the hunt starts
// (autobuild.json "bughuntLensProviders", e.g. {"security": "claude"}). A lens assigned to another
// provider is recorded as not covered by this one; it is never re-routed after a failure or refusal.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LENSES, PROVIDERS, filledBefore } from '../../../../core/skills/findings/findings.mjs';

// Every fill intake.mjs graph-input admitted, one JSON line each, written before the fill runs: a fill that stops before it is
// saved still keeps its lenses from being sent to that provider again. Append-only; never edited or removed.
export const FILL_ATTEMPTS = 'fill-attempts.jsonl';
export function readFillAttempts(stateDir) {
  const file = join(stateDir, FILL_ATTEMPTS);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter(line => line.trim()).map((line, i) => {
    try { return JSON.parse(line); } catch { throw new Error(`${file}:${i + 1} is not JSON; the fill record must not be edited`); }
  });
}

// The lenses `provider` must leave to another provider, as {lens: provider}. Throws on any malformed value.
export function lensAssignments(value, provider) {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error(`bughuntLensProviders must map lens names to ${PROVIDERS.join(' or ')}`);
  for (const [lens, to] of Object.entries(value)) {
    if (!LENSES.includes(lens)) throw new Error(`bughuntLensProviders: ${JSON.stringify(lens)} is not a lens (${LENSES.join(', ')})`);
    if (!PROVIDERS.includes(to)) throw new Error(`bughuntLensProviders.${lens} must be ${PROVIDERS.join(' or ')}`);
  }
  return Object.fromEntries(Object.entries(value).filter(([, to]) => to !== provider));
}

// The lenses a `mode` hunt on `provider` leaves to another provider, and the note a repair hunt prints. A fill is a
// discover run, so only a discover hunt leaves lenses assigned; a propose or fix hunt runs every lens and says so.
export function huntAssignments(value, provider, mode) {
  const assigned = lensAssignments(value, provider);
  if (mode === 'discover' || !Object.keys(assigned).length) return { elsewhere: mode === 'discover' ? assigned : {}, note: null };
  return { elsewhere: {}, note: `bughuntLensProviders applies to discover hunts only; this ${mode} hunt runs every lens on ${provider}` };
}

// One line per provider that still has lenses to fill in a finished hunt. It names the hunt's key, head and
// merge-base: the fill must intake the same checkout to the same key, or graph-input --fill refuses it. A lens a fill
// already sent to that provider at this head is never offered again.
export function awaitingFill(ledger, attempts = []) {
  if (!ledger || ledger.status !== 'done') return [];
  const byProvider = new Map();
  for (const c of ledger.coverage || []) if (c.assignedTo) byProvider.set(c.assignedTo, [...(byProvider.get(c.assignedTo) || []), c.lens]);
  const { head, mergeBase } = ledger.target || {};
  return [...byProvider].flatMap(([to, assigned]) => {
    const sent = assigned.filter(lens => filledBefore(ledger, head, to, [lens], attempts));
    const lenses = assigned.filter(lens => !sent.includes(lens));
    return [
      ...(lenses.length ? [`HUNT: awaiting ${lenses.join(',')} on ${to} (assigned by configuration before the hunt); `
        + `key=${ledger.key} head=${head} mergeBase=${mergeBase}; from this checkout, in ${to === 'claude' ? 'Claude Code' : 'Codex'}: `
        + `/bughunt --fill ${lenses.join(',')} --base ${mergeBase}`] : []),
      ...(sent.length ? [`HUNT: ${sent.join(',')} already went to ${to} by a fill at this head and is not offered again; `
        + `it stays not covered: a new hunt is the owner's decision`] : []),
    ];
  });
}
