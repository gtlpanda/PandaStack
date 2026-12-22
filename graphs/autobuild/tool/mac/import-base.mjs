// Match the final hunt's local-first base resolution. Do not transfer unrelated
// branches or the original remote's URL, credentials or configuration.
import { execFileSync } from 'node:child_process';
import { defaultBase } from '../../../build/skills/build-app/driver/finish.mjs';

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

function resolveBase() {
  const config = JSON.parse(git('show', 'HEAD:autobuild.json'));
  if (config.bughunt === false) return '';
  const base = config.bughuntBase || defaultBase(process.cwd());
  for (const candidate of [base, 'origin/' + base]) {
    let commit;
    try { commit = git('rev-parse', '--verify', '--end-of-options', candidate + '^{commit}'); }
    catch { continue; }
    const ref = git('rev-parse', '--symbolic-full-name', '--verify', '--end-of-options', candidate);
    if (/^refs\/(heads|tags|remotes)\//.test(ref)) return ref;
    // A pinned ancestor is already present in the branch bundle.
    if (/^[a-f0-9]+$/i.test(candidate)) {
      git('merge-base', '--is-ancestor', commit, 'HEAD');
      return '';
    }
    throw Error('Set bughuntBase to a branch, tag or pinned ancestor before import');
  }
  throw Error('Missing final hunt base. Fetch the configured base before importing.');
}
console.log(resolveBase());
