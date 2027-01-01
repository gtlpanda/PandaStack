#!/usr/bin/env node
// Standalone Codex entrypoint for the shared hunt graph. No Claude installation,
// branch switch, PR write or automatic landing is needed for discover mode.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runNativeHunt, withNativeRepoLock } from './native-runner.mjs';
import { prepareHunt } from './land.mjs';
import { refusedStart } from './earlier-declines.mjs';
import { chooseAssignments, awaitingFill, readFillAttempts } from './lens-providers.mjs';
import { gitEnv, safeGit } from './git-env.mjs';
import { git } from '../../../build/skills/build-app/driver/proc.mjs';
import { loadConfig, codexProjectlessConfig } from '../../../autobuild/tool/lib/config.mjs';
import { defaultBase } from '../../../build/skills/build-app/driver/finish.mjs';
import { resolveRunEndpoint } from '../../../autobuild/tool/lib/codex.mjs';
import { REPRODUCE, disposition } from '../../../../core/skills/findings/findings.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
// The git remotes whose address holds a login, in the repository's settings or through an insteadOf of the user's own. Codex can send
// its provider the remotes of the folder it runs in, and the model can read them itself. The user name of an SSH address is no secret.
export function remotesWithLogin(repo) {
  const { GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM, ...env } = gitEnv(); // gitEnv leaves the user's own settings out; here they count
  for (const name of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM']) if (process.env[name] !== undefined) env[name] = process.env[name];
  const listed = git(repo, ['config', '--null', '--get-regexp', '^(remote\\..*\\.(url|pushurl)|url\\..*\\.(insteadof|pushinsteadof))$'], { env });
  if (!listed.ok && listed.status !== 1) throw new Error(`the git remotes cannot be read (${listed.error ?? `git exited ${listed.status}`})`); // 1: there are none
  const holds = text => [...text.matchAll(/([a-z][a-z0-9+.-]*):\/\/([^/\s?#]*)@/gi)].some(([, scheme, login]) => !/ssh$/i.test(scheme) || login.includes(':'));
  return [...new Set(listed.stdout.split('\0').filter(holds).map(entry => /^remote\.(.*)\.(?:push)?url\n/s.exec(entry)?.[1] ?? 'a url.<address>.insteadOf setting'))];
}
// The endpoint --reproduce-on names (agent-config.json codex.endpoints), or null without one. It throws before the hunt prepares anything.
function testEndpoint(name, elsewhere, repo) {
  if (elsewhere[REPRODUCE] && name !== undefined) throw new Error(`--reproduce-on ${name}: "${REPRODUCE}" already leaves the tests to ${elsewhere[REPRODUCE]}; use one of the two`);
  try {
    const endpoint = resolveRunEndpoint(name), logins = endpoint ? remotesWithLogin(repo) : [];
    if (logins.length) throw new Error(`the endpoint could read a login: the address of ${logins.join(', ')} in the git settings holds one. Take it out (a credential helper can keep it), then start again`);
    return endpoint;
  } catch (e) { throw new Error(`--reproduce-on ${name}: ${e.message}`); }
}
export async function main(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!['--repo', '--base', '--backend', '--mode', '--codex-bin', '--reproduce-on'].includes(argv[i]) || !argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error('usage: native-cli.mjs --repo <repo> [--base <ref>] [--backend codex] [--mode discover|propose|fix] [--codex-bin <path>] [--reproduce-on <endpoint>]');
    opts[argv[i].slice(2)] = argv[i + 1];
  }
  if (opts.backend && opts.backend !== 'codex') throw new Error('Native CLI currently accepts --backend codex; Claude uses the same graph through Workflow');
  // The checkout's root, where its settings are, also when started in a folder below it.
  const start = realpathSync(opts.repo || process.cwd()), top = safeGit(start, ['rev-parse', '--show-toplevel']);
  if (!top.ok) throw new Error(`${start} is not a git checkout`);
  const repo = realpathSync(top.stdout.replace(/\n$/, ''));
  return withNativeRepoLock(repo, async lockToken => {
  const mode = opts.mode || 'discover';
  if (!['discover', 'propose', 'fix'].includes(mode)) throw new Error('mode must be discover, propose or fix');
  const config = existsSync(join(repo, 'autobuild.json')) ? loadConfig(repo, process.env, { backend: 'codex' }) : codexProjectlessConfig(repo, process.env);
  if (opts['codex-bin']) config.codexBin = opts['codex-bin'];
  const base = opts.base || config.bughuntBase || defaultBase(repo);
  // Checked before intake, so a malformed assignment stops the hunt before any work.
  const { elsewhere, note } = chooseAssignments(config.bughuntLensProviders, { env: process.env, provider: 'codex', mode });
  if (note) console.log(`note: ${note}`);
  const reproduceOn = testEndpoint(opts['reproduce-on'], elsewhere, repo);
  const refused = refusedStart(repo, safeGit(repo, ['rev-parse', 'HEAD']).stdout.trim(), 'codex', mode);
  if (refused) { console.log(refused); return 12; }
  let stateDir, fixBranch;
  if (mode === 'discover') {
    const p = spawnSync(process.execPath, [join(HERE, 'intake.mjs'), repo, '--base', base], { encoding: 'utf8', timeout: 120_000, maxBuffer: 8 * 1024 * 1024 });
    if (p.status !== 0 || !/^INTAKE: OK/m.test(p.stdout || '')) throw new Error(`intake failed: ${p.stdout || p.stderr || p.error?.message}`);
    stateDir = dirname(p.stdout.split('\n')[0].trim());
    for (const line of p.stdout.split('\n').filter(line => line.startsWith('note:'))) console.log(line);
  } else {
    const target = spawnSync('git', ['-C', repo, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' });
    if (target.status !== 0 || target.stdout.trim() === 'HEAD') throw new Error('Repair modes require a branch');
    const prep = prepareHunt({ repo, target: target.stdout.trim(), base, stamp: new Date().toISOString().replace(/[^0-9TZ]/g, ''), log: console.log });
    if (prep.error || prep.skip) throw new Error(`hunt preparation: ${prep.error || prep.skip}${prep.detail ? `: ${prep.detail}` : ''}`);
    stateDir = prep.stateDir;
    fixBranch = prep.branch;
  }
  const intake = JSON.parse(readFileSync(join(stateDir, 'intake.json'), 'utf8'));
  console.log(`Native hunt: ${mode}; lenses=${intake.lenses.routed.join(',')}; state=${stateDir}`);
  console.log('Reproduction and repair checks execute the reviewed code in isolated exports through evidence.mjs. No push or landing.');
  let stopping = false;
  const stop = () => { stopping = true; };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  try {
    const result = await runNativeHunt({ repo, tree: join(stateDir, 'tree'), stateDir, mode, fixBranch, config, elsewhere, reproduceOn, lockToken, log: console.log, stopped: () => stopping });
    if (result.ledger) console.log(`HUNT: ${result.ledger.status === 'done' && result.code === 0 ? disposition(result.ledger).disposition : 'incomplete'}; ledger=${join(stateDir, 'ledger.json')}`);
    if (result.code === 0) for (const line of awaitingFill(result.ledger, stateDir, readFillAttempts(stateDir))) console.log(line);
    return result.code || (disposition(result.ledger).disposition === 'pass' ? 0 : 12);
  } finally { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); }
  }, console.log);
}
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch(error => {
    console.error(error.message);
    process.exitCode = 12;
  });
}
