// Local Git facts only. Admission must use the throwing decision below.
import { spawnSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

function requireFact(ok) {
  if (!ok) throw Object.assign(new Error('Cannot determine refusal scope.'), { code: 'REFUSAL_STATE_INVALID' });
}

export function nativeTargetPrIdentity(target) {
  requireFact(target && ['branch', 'pr', 'range', 'detached'].includes(target.kind)
    && typeof target.head === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(target.head)
    && typeof target.label === 'string' && target.label.length);
  if (target.kind !== 'pr') {
    requireFact(target.pr == null);
    return null;
  }
  const number = Number(target.label.slice(4));
  requireFact(Number.isSafeInteger(number) && number > 0 && target.label === `PR #${number}`
    && (!Object.hasOwn(target, 'pr') || target.pr === number));
  return number;
}

// Only a proven disjoint target returns false. Invalid or incomplete history
// must never give a caller permission to admit a hunt or use cached coverage.
export function refusalScopeDecision(repo, receipt, target) {
  const saved = nativeTargetPrIdentity(receipt.target), current = nativeTargetPrIdentity(target);
  const from = receipt.target.head, to = target.head;
  const root = realpathSync(repo), common = receipt.repository;
  const env = { PATH: process.env.PATH, LC_ALL: 'C', GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  function git(...args) {
    const result = spawnSync('git', ['-C', root, ...args], {
      env, encoding: 'utf8', timeout: 15000, maxBuffer: 64 * 1024 * 1024,
    });
    requireFact(!result.error && !result.signal && !result.stderr
      && (result.status === 0 || (args[0] === 'merge-base' && result.status === 1)));
    return result;
  }
  requireFact(git('rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir').stdout
    === `${root}\n${common}\n`);
  requireFact(git('rev-parse', '--is-shallow-repository').stdout === 'false\n');
  for (const path of ['info/grafts', 'objects/info/alternates', 'objects/info/http-alternates']) {
    try { lstatSync(join(common, path)); }
    catch (error) { if (error.code === 'ENOENT') continue; }
    requireFact(false);
  }
  const heads = [...new Set([from, to])];
  for (const head of heads) requireFact(git('cat-file', '-t', head).stdout === 'commit\n');
  const walk = git('rev-list', '--objects', '--missing=print', '--no-object-names', ...heads).stdout;
  requireFact(walk.endsWith('\n') && !/[^0-9a-f\n]/.test(walk) && heads.every(head => walk.includes(head + '\n')));
  if (from === to) return true;
  const ancestry = git('merge-base', '--is-ancestor', from, to);
  requireFact(ancestry.stdout === '');
  return ancestry.status === 0 || (saved !== null && saved === current);
}

// Positive evidence of a match only. A negative result does not prove independence.
export function refusalAppliesToTarget(repo, receipt, target) {
  try { return refusalScopeDecision(repo, receipt, target); }
  catch { return false; }
}
