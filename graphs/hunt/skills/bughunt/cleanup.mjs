import { isDeepStrictEqual } from 'node:util';

function publicationView(ledger) {
  const omitted = value => value && Object.hasOwn(value, 'reason') && value.reason === undefined;
  const runs = ledger?.runs, index = runs?.length - 1, latest = runs?.[index];
  if (!omitted(ledger) && !omitted(latest)) return ledger;
  const fields = Object.getOwnPropertyDescriptors(ledger);
  if (omitted(ledger)) delete fields.reason;
  if (omitted(latest)) {
    const runFields = Object.getOwnPropertyDescriptors(latest), entries = Object.getOwnPropertyDescriptors(runs);
    if (!Object.hasOwn(fields.runs ?? {}, 'value') || !Object.hasOwn(entries[index] ?? {}, 'value')) return ledger;
    delete runFields.reason;
    entries[index].value = Object.create(Object.getPrototypeOf(latest), runFields);
    fields.runs.value = Object.defineProperties(Object.setPrototypeOf([], Object.getPrototypeOf(runs)), entries);
  }
  return Object.create(Object.getPrototypeOf(ledger), fields);
}

export function isCleanupPublication(input) {
  try { return matchesPublication(input); } catch { return false; }
}

function matchesPublication({ ledger, lastRun, finished, returnedLedger, reportMatches }) {
  return finished === true
    && typeof lastRun?.at === 'string' && lastRun.at.length > 0
    && typeof lastRun.head === 'string' && lastRun.head.length > 0
    && (isDeepStrictEqual(ledger, returnedLedger) || isDeepStrictEqual(ledger, publicationView(returnedLedger)))
    && reportMatches === true;
}
