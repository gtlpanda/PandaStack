// Local Git facts only. Admission must use the throwing decision below.
import { spawnSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

function requireFact(ok) {
  if (!ok) throw Object.assign(new Error('Cannot determine refusal scope.'), { code: 'REFUSAL_STATE_INVALID' });
}

export function nativeTargetPrIdentity(target, historical = false) {
  requireFact(target && ['branch', 'pr', 'range', 'detached'].includes(target.kind)
    && typeof target.head === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(target.head)
    && typeof target.label === 'string' && target.label.length);
  if (target.kind !== 'pr') {
    requireFact(target.pr == null);
    return null;
  }
  const label = historical ? target.label.replace(/^(PR #[1-9][0-9]*): [\s\S]+$/, '$1') : target.label;
  const number = Number(label.slice(4));
  requireFact(Number.isSafeInteger(number) && number > 0 && label === `PR #${number}`
    && (!Object.hasOwn(target, 'pr') || target.pr === number));
  if (target.url != null) prRepository(target, number);
  return number;
}

export function validRepositoryId(id) {
  return (typeof id === 'string' && /^[A-Za-z0-9_=-]{1,256}$/.test(id)) || (Number.isSafeInteger(id) && id > 0);
}
function prRepository(target, number) {
  requireFact(typeof target.url === 'string');
  const match = /^https:\/\/([A-Za-z0-9.-]+(?::[0-9]+)?\/[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)$/.exec(target.url);
  requireFact(match && match[2] === String(number));
  let url;
  try { url = new URL(target.url); } catch { requireFact(false); }
  const path = match[1].slice(match[1].indexOf('/'));
  requireFact(url.pathname === path + '/pull/' + number);
  return url.host + path.toLowerCase();
}

// Only a proven disjoint target returns false. Invalid or incomplete history
// must never give a caller permission to admit a hunt or use cached coverage.
export function refusalScopeDecision(repo, receipt, target) {
  const current = nativeTargetPrIdentity(target);
  requireFact(receipt?.target && typeof receipt.target === 'object' && !Array.isArray(receipt.target));
  const from = receipt.target.head, to = target.head;
  const root = realpathSync(repo), common = receipt.repository;
  const env = { PATH: process.env.PATH, LC_ALL: 'C', GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  function git(...args) {
    const result = spawnSync('git', ['-C', root, ...args], {
      env, encoding: 'utf8', timeout: 15000, maxBuffer: 64 * 1024 * 1024,
    });
    if (args[0] === 'rev-list' && result.error?.code === 'ENOBUFS') {
      throw Object.assign(new Error('Git object walk exceeded 64 MiB. Scope remains unknown and review is blocked.'),
        { code: 'REFUSAL_STATE_INVALID' });
    }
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
  requireFact(typeof from === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(from));
  const heads = [...new Set([from, to])];
  for (const head of heads) requireFact(git('cat-file', '-t', head).stdout === 'commit\n');
  const walk = git('rev-list', '--objects', '--missing=print', '--no-object-names', ...heads).stdout;
  requireFact(walk.endsWith('\n') && !/[^0-9a-f\n]/.test(walk) && heads.every(head => walk.includes(head + '\n')));
  if (from === to) return true;
  const ancestry = git('merge-base', '--is-ancestor', from, to);
  requireFact(ancestry.stdout === '');
  if (ancestry.status === 0) return true;
  if (current === null) return false;
  const saved = nativeTargetPrIdentity(receipt.target, true);
  if (saved !== current) return false;
  // A legacy number alone neither proves a match nor proves independence.
  const before = prRepository(receipt.target, saved), after = prRepository(target, current);
  const left = receipt.target.repositoryId, right = target.repositoryId;
  if (left != null && right != null) {
    requireFact(validRepositoryId(left) && validRepositoryId(right));
    requireFact(before.split('/')[0] === after.split('/')[0]);
    if (String(left) === String(right)) return true;
    requireFact(before !== after && /^\d+$/.test(left) === /^\d+$/.test(right));
    return false;
  }
  requireFact(before === after); // Different paths can be a rename.
  return true;
}
