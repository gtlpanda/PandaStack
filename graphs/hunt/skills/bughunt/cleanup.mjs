import { isDeepStrictEqual } from 'node:util';

export function isCleanupPublication({ ledger, lastRun, finished, returnedLedger, reportMatches }) {
  return finished === true
    && typeof lastRun?.at === 'string' && lastRun.at.length > 0
    && typeof lastRun.head === 'string' && lastRun.head.length > 0
    && isDeepStrictEqual(ledger, returnedLedger)
    && reportMatches === true;
}
