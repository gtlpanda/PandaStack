// A split hunt's configuration: which provider runs a lens, chosen before the hunt starts
// (autobuild.json "bughuntLensProviders", e.g. {"security": "claude"}). A lens assigned to another
// provider is recorded as not covered by this one; it is never re-routed after a failure or refusal.
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { LENSES, PROVIDERS, filledBefore } from '../../../../core/skills/findings/findings.mjs';

// Every fill intake.mjs graph-input admitted, recorded before the fill runs, so a fill that stops or never launches
// still keeps its lens from going to that provider again. One marker file per head, provider and lens, named
// <head>-<provider>-<lens>, in <git common dir>/bughunt/fill-attempts: shared by every hunt key (a branch, a rename or
// a detached checkout at the same commit), and created exclusively, so two fills of one lens cannot both start.
// Never edited or removed.
export const FILL_ATTEMPTS = 'fill-attempts';
const MARKER = new RegExp(`^([0-9a-f]{40}|[0-9a-f]{64})-(${PROVIDERS.join('|')})-(${LENSES.join('|')})$`);
const markerDir = stateDir => join(dirname(stateDir), FILL_ATTEMPTS);
export function readFillAttempts(stateDir) {
  const dir = markerDir(stateDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).map(name => {
    const m = MARKER.exec(name);
    if (!m) throw new Error(`${join(dir, name)} is not a fill record; the fill record must not be edited`);
    return { head: m[1], provider: m[2], lenses: [m[3]] };
  });
}
// Throws, naming the lens, when a marker already exists: the check and the record are one step.
export function recordFillAttempt(stateDir, { head, provider, lenses, key, at }) {
  const dir = markerDir(stateDir);
  mkdirSync(dir, { recursive: true });
  for (const lens of lenses) {
    let fd;
    try { fd = openSync(join(dir, `${head}-${provider}-${lens}`), 'wx'); } catch (e) {
      if (e.code === 'EEXIST') throw new Error(`${lens} was already started on ${provider} by a fill at this head; it is never started there again (a new hunt is the owner's decision)`);
      throw e;
    }
    try { writeSync(fd, JSON.stringify({ key, at }) + '\n'); } finally { closeSync(fd); }
  }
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
// already started on that provider at this head is never offered again.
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
      ...(sent.length ? [`HUNT: ${sent.join(',')} already started on ${to} by a fill at this head and is not offered again; `
        + `it stays not covered: a new hunt is the owner's decision`] : []),
    ];
  });
}
