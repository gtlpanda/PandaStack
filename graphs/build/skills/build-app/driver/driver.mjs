#!/usr/bin/env node
import { withTrackedRun } from '../../../../../core/skills/run-records/tracking.mjs'
import { buildTracking, autobuildTracking } from '../../../../../core/skills/native-runtime/adapters.mjs'
import { readAgentConfig } from '../../../../../scripts/agent-config.mjs'
// driver.mjs — the /build-app driver: builds an approved backlog unattended, one
// slice per fresh headless `claude -p "/dev --slice ..."` session, landing each on
// integration/<app> only after its own checks pass.
//
//   node driver.mjs run    --repo <path> --app <slug> [--no-pr|--pr] [--backend claude|codex]
//                          build until done, a brake, or a stop;
//                          when every slice has landed: a final QA pass, then a push and one PR.
//                          --no-pr holds for every later run of the app until one passes --pr.
//                          --backend picks the provider. Without it, the app you are in (Codex CLI or
//                          Claude Code) decides, else claude. A build runs on one provider from its
//                          first session to its PR: the driver never falls back to the other.
//   node driver.mjs status --repo <path> --app <slug>   print status.json
//   node driver.mjs stop   --repo <path> --app <slug>   stop a running driver (and its session)
//   node driver.mjs resume --repo <path> --app <slug>   after a brake: the brake counters start over
//   node driver.mjs unblock --repo <path> --app <slug> --slice S<n> --answer <text> [--answer <text>]
//
// State: <git dir>/harness-build/<app>/ (ledger.json, status.json, driver.pid,
// logs/), never committed. The next-step rules and the brakes are backlog.mjs's.
// The loop's shape (lock, usage-limit waits, independent checks) follows the
// autobuild kit's lib/loop.mjs.
//
// Exit codes: 0 every slice landed   3 a brake (the reason is in status.json)
//   6 preflight failed   7 the API stayed overloaded (run again later)
//   8 a usage limit resets too far away (run again later)
//   9 billing or spend limit   10 auth problem   11 another driver (or a session it started) runs for this app
//   12 the repo is in a state the driver will not touch   13 the push or the PR failed   130 stopped
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  validateBacklog, ledgerPath, readLedger, writeLedger, nextSlice, frozenFiles, mayLand, recordOutcome, brake, sliceState, resume, unblock,
} from '../../../../../core/skills/backlog/backlog.mjs'
import { defaultBase, finalQaPrompt, qaReport, prBody, pushAndOpenPr } from './finish.mjs'
import { isPrFirstDelivery } from '../../../../hunt/skills/bughunt/gate.mjs'
import { prepareHunt, readHunt, landHunt, keepAttempt, bughuntPrompt, bughuntLine } from '../../../../hunt/skills/bughunt/land.mjs'
import { afterUnfinishedHunt, beforeRepairHunt } from '../../../../hunt/skills/bughunt/earlier-declines.mjs'
import { parseResetTime, planLimitWait } from '../../../../../core/skills/native-runtime/limits.mjs'
import { buildEnv, git, run, isOurs, tail } from './proc.mjs'
import { sessionSettings, sliceArgs, runClaude, runChild, sessionVerdict, probeUntilAvailable, stopSessions, writeJson, readResult, readText, NO_BG_CEILING } from './session.mjs'
import { sliceChecks, devReport, outcomeOf, TEST_FILE } from './checks.mjs'
import {
  INSTALL_ROOT, QA_LOOP_CLI, HUNT_CLI, codexRunConfig, slicePrompt, sliceRules, runSliceSession, runProbeSession, codexVerdict, tokenUsage,
  controlDigest, controlChanges, hostCommit, commitIdentity, restoreFrozenTests, writeQaArgs, qaLoopTimeoutMs, readQaReport, readQaError, huntArgs, huntStateDir, huntPrep,
} from './codex-session.mjs'
import { readCodexResult } from '../../../../autobuild/tool/lib/codex.mjs'
import { deliverSignals } from '../../../../autobuild/tool/lib/proc.mjs'
import { cutOff } from '../../../../autobuild/tool/lib/stop.mjs'
import { detectHostProvider } from '../../../../../core/skills/native-runtime/host-provider.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR || join(process.env.HOME || '', '.claude')
export const EXIT = { done: 0, brake: 3, preflight: 6, apiDown: 7, limitTooFar: 8, billing: 9, auth: 10, locked: 11, gitState: 12, pr: 13, stopped: 130 }

// Everything a test may change comes from the environment, with these defaults.
// `backend` is 'claude' (the default) or 'codex'. On Codex the verify default and the native CLIs come from the
// checkout this driver runs from, so a Codex-only machine needs no ~/.claude.
export function settingsFromEnv(env = process.env, backend = 'claude') {
  const num = (k, d) => (env[k] !== undefined && Number.isFinite(Number(env[k])) ? Number(env[k]) : d)
  // A session deadline must be above 0 (core's launcher refuses anything else); like an unreadable value, any
  // other falls back to the default.
  const deadline = (k, d) => { const value = num(k, d); return value > 0 ? value : d }
  const codex = backend === 'codex'
  return {
    backend: codex ? 'codex' : 'claude',
    bin: codex ? (env.HARNESS_BUILD_CODEX_BIN || env.AUTOBUILD_CODEX_BIN || 'codex') : (env.HARNESS_BUILD_CLAUDE_BIN || 'claude'),
    model: codex ? 'codex' : (env.HARNESS_BUILD_MODEL || readAgentConfig().claude.orchestrator.model),
    verifyCommand: env.HARNESS_BUILD_VERIFY || `bash "${codex ? join(INSTALL_ROOT, 'core', 'skills', 'verify', 'verify.sh') : join(CONFIG_DIR, 'skills', 'verify', 'verify.sh')}"`,
    // The native CLIs the Codex final QA and bug hunt run (a test points these at a stub).
    qaLoopCli: env.HARNESS_BUILD_QA_LOOP || QA_LOOP_CLI,
    huntCli: env.HARNESS_BUILD_HUNT_CLI || HUNT_CLI,
    sessionTimeoutMs: deadline('HARNESS_BUILD_SESSION_TIMEOUT_MS', 6 * 3_600_000),
    maxSleepMs: num('HARNESS_BUILD_MAX_SLEEP_MS', Infinity),
    maxLimitWaitHours: num('HARNESS_BUILD_MAX_LIMIT_WAIT_HOURS', 26),
    probeMinutes: num('HARNESS_BUILD_PROBE_MINUTES', 30),
    marginMinutes: 3,
    transientWaitMinutes: num('HARNESS_BUILD_TRANSIENT_WAIT_MINUTES', 10),
    maxTransientRetries: 3,
    notify: env.PANDASTACK_NOTIFY || '',
    gh: env.HARNESS_BUILD_GH || 'gh',
    // The bug hunt in fix mode after the final QA: on unless set to 0.
    bughunt: env.HARNESS_BUILD_BUGHUNT !== '0',
  }
}

export function stateDirOf(repo, app) {
  const r = git(repo, ['rev-parse', '--path-format=absolute', '--git-path', 'harness-build'])
  if (!r.ok) throw new Error(`${repo} is not a git repo`)
  return dirname(ledgerPath(r.stdout.trim(), app))
}

// The backlog as the integration branch holds it: slice branches may change the
// working tree's copy, never the one the driver builds from.
function readBacklogAt(repo, integration) {
  const shown = git(repo, ['show', `${integration}:docs/backlog.json`])
  if (!shown.ok) return { problems: [`${integration} has no docs/backlog.json`] }
  let backlog
  try { backlog = JSON.parse(shown.stdout) } catch (e) { return { problems: [`docs/backlog.json on ${integration} is not valid JSON: ${e.message}`] } }
  return { backlog, problems: validateBacklog(backlog) }
}

// isOurs lives in proc.mjs, shared with autobuild's loop lock.
export { isOurs }
function readPid(file) {
  return existsSync(file) ? Number(readFileSync(file, 'utf8').trim()) : 0
}

// After a crash: a pending slice whose `S<n>: ` commits are already on
// integration landed before the ledger was written. Record it, with the test
// files those commits touched, instead of building it again. The same for a
// declined slice whose commits another provider's session put there. Commits
// that are on the base branch too are not this app's: every app starts at S1.
function reconcile(repo, integration, backlog, ledger, log) {
  const base = defaultBase(repo)
  const subjects = git(repo, ['log', '--ignore-missing', '--format=%H %s', integration, `^refs/heads/${base}`, `^refs/remotes/origin/${base}`, '--']).stdout.split('\n').filter(Boolean)
  for (const sl of backlog.slices) {
    const state = sliceState(ledger, sl.id)
    if (!mayLand(state)) continue
    const shas = subjects.filter(l => l.slice(41).startsWith(`${sl.id}: `)).map(l => l.slice(0, 40))
    if (!shas.length) continue
    const files = shas.flatMap(sha => git(repo, ['show', '-m', '--first-parent', '--name-only', '--no-renames', '--format=', sha]).stdout.split('\n').filter(Boolean))
    const frozen = [...new Set(files)].filter(f => TEST_FILE.test(f) && git(repo, ['cat-file', '-e', `${integration}:${f}`]).ok)
    ledger = recordOutcome(ledger, sl.id, { kind: 'landed', frozen })
    log(`${sl.id}: already on ${integration} (${state.declinedBy ? `landed outside this build after ${state.declinedBy.join(', ')} declined it` : 'the driver stopped before recording it'}); recorded as landed`)
  }
  return ledger
}

export async function runDriver(options, cfg = settingsFromEnv(process.env, options.backend)) {
  if (cfg.backend !== 'codex') return withTrackedRun(buildTracking(options.repo, cfg.model, 'build-app'), () => runDriverWork(options, cfg))
  let codexCfg
  try { codexCfg = codexRunConfig(realpathSync(resolve(options.repo)), { bin: cfg.bin, sessionTimeoutMs: cfg.sessionTimeoutMs }) } catch (e) {
    console.error(`driver: cannot set up the Codex backend: ${e.message}`)
    return EXIT.preflight
  }
  return withTrackedRun(autobuildTracking(codexCfg, 'build-app'), () => runDriverWork(options, cfg, codexCfg))
}

async function runDriverWork({ repo: given, app, noPr: noPrFlag = null }, cfg, codexCfg = null) {
  const codex = cfg.backend === 'codex'
  // One real path: the guard compares file paths against it.
  const repo = realpathSync(resolve(given))
  const integration = `integration/${app}`
  const state = stateDirOf(repo, app)
  const logs = join(state, 'logs')
  mkdirSync(logs, { recursive: true })
  // --no-pr is remembered: a resumed build never pushes what its start opted out of.
  let before = {}
  try { before = JSON.parse(readFileSync(join(state, 'status.json'), 'utf8')) } catch { before = {} }
  const noPr = noPrFlag === null ? before.noPr === true : noPrFlag
  // The sum of the cost each session of this app reported in its result line
  // (read once per session: a stream log repeats its result line). A session
  // killed before it wrote one (a timeout, a SIGKILL) reports nothing, and its
  // log line says "no result line" instead of a misleading $0.00.
  let spent = Number.isFinite(Number(before.costUsd)) ? Number(before.costUsd) : 0
  const charge = logFile => {
    const r = readResult(logFile)
    if (!r || !Number.isFinite(Number(r.total_cost_usd))) return 'no result line, cost unknown'
    spent += Number(r.total_cost_usd)
    return `$${Number(r.total_cost_usd).toFixed(2)}`
  }
  // Codex reports tokens, not dollars: their sum is kept in status.json in place of a cost.
  let tokens = before.tokens && Number.isFinite(Number(before.tokens.input)) && Number.isFinite(Number(before.tokens.output)) ? { input: Number(before.tokens.input), output: Number(before.tokens.output) } : { input: 0, output: 0 }
  const chargeTokens = logFile => {
    const used = tokenUsage(logFile)
    tokens = { input: tokens.input + used.input, output: tokens.output + used.output }
    return `${used.input} in / ${used.output} out tokens`
  }
  const files = {
    ledger: join(state, 'ledger.json'), status: join(state, 'status.json'), pid: join(state, 'driver.pid'),
    settings: join(state, 'session-settings.json'), guard: join(state, 'guard.json'), stopFailure: join(state, 'stop-failure.json'), session: join(state, 'session.pid'),
    driverLog: join(logs, 'driver.log'), probe: join(logs, 'probe.jsonl'), finalQa: join(state, 'final-qa.json'), hunt: join(state, 'bughunt.json'),
    backend: join(state, 'backend.json'), refusal: join(state, 'provider-refusal.json'),
    devLedger: join(git(repo, ['rev-parse', '--path-format=absolute', '--git-path', 'harness-dev']).stdout.trim(), 'ledger.json'),
  }
  // Bookkeeping never crashes the driver: if the state directory vanishes, the
  // line still reaches stdout and the run ends on its own terms.
  const log = message => {
    const line = `[${new Date().toISOString().replace(/\.\d+Z$/, 'Z')}] ${message}`
    console.log(line)
    try { appendFileSync(files.driverLog, `${line}\n`) } catch (e) { console.error(`driver: cannot write ${files.driverLog}: ${e.code || e.message}`) }
  }
  const status = (fields) => {
    try { writeJson(files.status, { app, integration, backend: cfg.backend, pid: process.pid, noPr, ...(codex ? { tokens } : { costUsd: Math.round(spent * 100) / 100 }), updatedAt: new Date().toISOString(), ...fields }) } catch (e) { console.error(`driver: cannot write ${files.status}: ${e.code || e.message}`) }
  }
  const notify = message => {
    if (!cfg.notify) return
    const r = run('bash', ['-c', `${cfg.notify} "$1"`, 'notify', `build-app ${app}: ${message}`], { timeoutMs: 60_000 })
    if (!r.ok) log(`notify failed (exit ${r.status}): ${r.out.trim().slice(0, 300)}`)
  }
  let stopping = null // the signal that asked for a stop
  // Waits end early on a stop, so a stop during an hours-long limit wait is prompt.
  let wake = () => {}
  const sleepMs = ms => stopping ? Promise.resolve() : new Promise(r => {
    const t = setTimeout(r, Math.min(ms, cfg.maxSleepMs))
    wake = () => { clearTimeout(t); r() }
  })
  const end = (code, state_, message, extra = {}) => {
    log(message)
    status({ state: state_, exitCode: code, message, ...extra })
    notify(message)
    return code
  }

  // One driver per app, and no session left running by one that was killed.
  const other = readPid(files.pid)
  if (other !== process.pid && isOurs(other, 'driver.mjs')) { log(`another driver (pid ${other}) is building ${app}`); return EXIT.locked }
  const orphan = readPid(files.session)
  // A Codex build's session is codex itself or one of the native CLIs it runs.
  if ([cfg.bin, ...(codex ? ['qa-loop.mjs', 'native-cli.mjs'] : [])].some(marker => isOurs(orphan, marker))) { log(`a session an earlier driver started (pid ${orphan}) is still running in ${repo}; stop it first`); return EXIT.locked }
  writeFileSync(files.pid, String(process.pid))
  const onSignal = (signal = 'SIGTERM') => {
    // A Ctrl-C after another stop still reached the command that runs (see cutOff).
    if (stopping) { if (signal === 'SIGINT') stopping = signal; return }
    stopping = signal
    log('stop requested; ending the running session')
    wake()
    stopSessions().catch(() => {})
  }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
  // Whether a stop was asked for, also while a verify or a Git command blocked this process.
  const stopRequested = async () => {
    await deliverSignals()
    return stopping
  }
  // Every end that is no success. Ctrl-C reaches the commands the driver runs too (gh, the hunt's intake), and a person who
  // stopped the build wants no other exit code. Never for changed Git control files: a later run would not notice them.
  const failed = async (code, state_, message, extra) => await stopRequested()
    ? end(EXIT.stopped, 'stopped', `stopped by request; ${message}`, extra) : end(code, state_, message, extra)

  // A fresh branch from integration for an attempt. One left by a driver that
  // died mid-attempt is kept first, never reset. Returns the attempt's time
  // stamp, or null when git refused.
  const freshBranch = (id, branch) => {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
    if (git(repo, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`]).ok && git(repo, ['rev-list', '--count', `${integration}..${branch}`]).stdout.trim() !== '0') {
      git(repo, ['branch', '-q', '-f', `attempt/${id}-${stamp}-recovered`, branch])
      log(`${id}: kept the commits a stopped driver left on ${branch} as attempt/${id}-${stamp}-recovered`)
    }
    return git(repo, ['checkout', '-q', '-B', branch, integration]).ok ? stamp : null
  }

  // The bug hunt over the whole branch, in fix mode, once the final QA has
  // landed. The driver runs intake and makes the fix worktree itself, so the
  // session never touches a branch; the guard opens only the hunt's state dir.
  // Fixes land on the integration branch only after the driver's own checks.
  // Returns {line} for the PR body, or {ended} when the run must stop here.
  const runHunt = async base => {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
    // A hunt already landed at this head (a resume after a failed push) is not repeated.
    const head0 = git(repo, ['rev-parse', integration]).stdout.trim()
    let previous = null
    try { previous = JSON.parse(readFileSync(files.hunt, 'utf8')) } catch { previous = null }
    if (previous && previous.head === head0 && typeof previous.line === 'string') {
      log(`bug hunt: already landed at ${head0.slice(0, 7)}; not repeated`)
      return { line: previous.line }
    }
    let prep, logFile, code, huntCost, huntOut = ''
    // Asked before anything sets the saved review aside. Another provider may have hunted this commit since.
    if (codex) {
      const { passed, refused } = beforeRepairHunt({ repo, head: head0, provider: 'codex', base, log })
      if (passed) {
        log(`bug hunt: a finished hunt passed at ${head0.slice(0, 7)} after codex declined a step; not repeated`)
        return { line: `The bug hunt passed at ${head0.slice(0, 7)}, after codex declined a step there.` }
      }
      if (refused) return { ended: await failed(EXIT.brake, 'braked', `the bug hunt was not started: ${refused} Every slice and the final QA stay landed`) }
    }
    if (codex) {
      // The native CLI prepares the hunt itself (intake and the fix worktree), runs it on Codex, and never lands.
      logFile = join(logs, `bughunt-${stamp}.log`)
      status({ state: 'running', slice: 'bughunt', message: 'bug hunt over the whole branch (fix mode, Codex)', log: logFile })
      log(`bug hunt over ${integration} in fix mode on Codex (${cfg.huntCli} --backend codex)`)
      code = await runChild({ bin: process.execPath, repo, logFile, timeoutMs: cfg.sessionTimeoutMs, pidFile: files.session, args: huntArgs({ repo, base, codexBin: cfg.bin, cli: cfg.huntCli }), env: buildEnv() })
      huntCost = 'tokens not metered by the native hunt'
      try { huntOut = readFileSync(logFile, 'utf8') } catch { huntOut = '' }
      const huntErr = readText(`${logFile}.stderr`)
      const stateDir = huntStateDir(huntOut)
      if (!stateDir) {
        const skip = /hunt preparation: (.*nothing to review.*)/.exec(huntErr)
        if (skip) {
          log(`bug hunt skipped: ${skip[1].trim()}`)
          return { line: `The bug hunt did not run: ${skip[1].trim()}.` }
        }
        return { ended: await failed(EXIT.brake, 'braked', `the native bug hunt did not start (exit ${code}: ${tail(huntErr || huntOut, 3).replace(/\n/g, ' | ')}); every slice and the final QA stay landed: run /build-app resume to retry it`) }
      }
      prep = huntPrep(stateDir, head0)
      if (!prep) return { ended: await failed(EXIT.brake, 'braked', `the native bug hunt wrote no readable intake.json in ${stateDir}`) }
    } else {
      prep = prepareHunt({ repo, target: integration, base, stamp, log })
      if (prep.skip) {
        log(`bug hunt skipped: ${prep.skip}`)
        return { line: `The bug hunt did not run: ${prep.skip}.` }
      }
      if (prep.error === 'intake') return { ended: await failed(EXIT.brake, 'braked', `the bug hunt's intake failed (${prep.detail}); every slice and the final QA stay landed: run /build-app resume to retry it`) }
      if (prep.error === 'intake-json') return { ended: await failed(EXIT.brake, 'braked', `the bug hunt's intake wrote no readable intake.json: ${prep.detail}`) }
      if (prep.error === 'worktree') return { ended: await failed(EXIT.gitState, 'failed', `could not create the bug hunt's fix worktree on ${prep.branch}`) }
      rmSync(files.stopFailure, { force: true })
      writeJson(files.guard, { repo, frozen: frozenFiles(ledger), writable: [], writableDirs: [prep.stateDir] })
      logFile = join(logs, `bughunt-${stamp}.jsonl`)
      status({ state: 'running', slice: 'bughunt', message: 'bug hunt over the whole branch (fix mode)', log: logFile })
      log(`bug hunt over ${integration} in fix mode (state ${prep.stateDir})`)
      code = await runClaude({
        bin: cfg.bin, repo, logFile, timeoutMs: cfg.sessionTimeoutMs, pidFile: files.session,
        args: sliceArgs({ prompt: bughuntPrompt({ repo, stateDir: prep.stateDir, configDir: CONFIG_DIR, branch: prep.branch }), model: cfg.model, settingsFile: files.settings }),
        env: buildEnv({ ...NO_BG_CEILING, HARNESS_BUILD_ACTIVE: '1', HARNESS_BUILD_GUARD: files.guard, HARNESS_BUILD_STOP_FAILURE: files.stopFailure }),
      })
      huntCost = charge(logFile)
    }
    const { stateDir, key, branch, head } = prep
    const keep = why => `${why}; its branch is kept as ${keepAttempt(repo, branch, stamp)}`
    if (stopping) return { ended: end(EXIT.stopped, 'stopped', keep(`stopped by request during the bug hunt (${huntCost}); every slice and the final QA stay landed`)) }
    const { ledger: hl, lastRun, finished } = readHunt({ stateDir, key, head })
    if (!finished) {
      const verdict = codex ? { kind: 'normal', message: '' } : sessionVerdict(logFile, files.stopFailure)
      // The native hunt exits with the driver's own codes for a usage limit (8), billing (9) and auth (10).
      const byKind = { billing: EXIT.billing, auth: EXIT.auth, usage_limit: EXIT.limitTooFar, transient: EXIT.apiDown }
      const exitCode = codex && [EXIT.limitTooFar, EXIT.billing, EXIT.auth].includes(code) ? code : byKind[verdict.kind] || EXIT.brake
      return { ended: await failed(exitCode, exitCode === EXIT.brake ? 'braked' : 'paused', keep(`the bug hunt did not finish (exit ${code}, ${huntCost}${lastRun ? `; its last run: ${lastRun.status}${lastRun.reason ? `: ${lastRun.reason}` : ''}` : '; it saved no run'}${verdict.message ? `, ${verdict.message}` : ''}); every slice and the final QA stay landed: ${afterUnfinishedHunt(repo, head, codex ? 'codex' : 'claude', 'run /build-app resume to retry it')}`)) }
    }
    const landed = await landHunt({ repo, integration, prep, frozen: frozenFiles(ledger), verifyCommand: cfg.verifyCommand, ledger: hl, stopped: () => stopping })
    if (landed.stopped) return { ended: end(EXIT.stopped, 'stopped', keep(`stopped by request during the bug hunt's checks (${huntCost}); every slice and the final QA stay landed`)) }
    if (landed.problems) return { ended: await failed(EXIT.brake, 'braked', keep(`the bug hunt's fixes did not pass the driver's checks (${huntCost}): ${landed.problems.join('; ')}`)) }
    if (landed.ffFailed) return { ended: await failed(EXIT.gitState, 'failed', keep(`the bug hunt's fixes could not be fast-forwarded onto ${integration}`)) }
    const line = bughuntLine(hl, landed.commits > 0)
    writeJson(files.hunt, { head: git(repo, ['rev-parse', integration]).stdout.trim(), line })
    log(`bug hunt: ${landed.commits} verified fix(es) landed on ${integration} (${huntCost})`)
    return { line }
  }

  // Every slice landed: one QA pass over the whole branch, then the push and the PR.
  // Running again after a failure here repeats only this part.
  let backlog
  let ledger
  const finishRun = async () => {
    const base = defaultBase(repo)
    if (isPrFirstDelivery(repo)) {
      const pendingChecks = ['full-regressions', 'final-qa', 'bughunt', 'review']
      const pending = 'Full regressions, final QA, bug hunt and review are pending at the PR/merge stage; nothing is merged or deployed.'
      if (noPr) return end(EXIT.done, 'ready_for_pr', `Every slice landed on ${integration}; --no-pr, so nothing was pushed. ${pending}`, { pendingChecks })
      let pr
      try {
        pr = await pushAndOpenPr({ repo, integration, base, gh: cfg.gh, stopRequested, draft: true,
          title: `${app}: draft built from the backlog`,
          body: prBody(backlog, ledger, 'Pending: final QA and full regressions must run in the PR before merge.', 'Pending: bug hunt and review must complete before merge.', cfg.backend) })
      } catch (e) {
        if (e.stopped) return end(EXIT.stopped, 'stopped', `stopped by request: every slice landed, but ${e.message}; run /build-app resume to go on. ${pending}`, { pendingChecks })
        return await failed(EXIT.pr, 'failed', `Every slice landed, but draft PR delivery failed: ${e.message}. ${pending}`, { pendingChecks })
      }
      return end(EXIT.done, 'awaiting_review', `Draft PR is open: ${pr}. ${pending}`, { pr, draft: true, pendingChecks })
    }
    const branch = 'slice/final'
    log(`every slice landed on ${integration}; final QA over the whole branch against ${base}`)
    const stamp = freshBranch('final', branch)
    if (!stamp) return await failed(EXIT.gitState, 'failed', `could not create ${branch} from ${integration}`)
    rmSync(files.finalQa, { force: true })
    rmSync(files.stopFailure, { force: true })
    // The one file in .git the QA session writes: its report.
    writeJson(files.guard, { repo, frozen: frozenFiles(ledger), writable: [files.finalQa] })
    const attempt = `final-${stamp}`
    const logFile = join(logs, `${attempt}.jsonl`)
    status({ state: 'running', slice: 'final', message: 'final QA over the whole branch', log: logFile })
    let code, qaCost
    if (codex) {
      // The native QA loop (graphs/qa/tool/qa-loop.mjs) never commits: the driver commits what it touched.
      const argsFile = join(state, 'final-qa-args.json')
      const { timeoutMs: hostTimeoutMs } = writeQaArgs(argsFile, { repo, base, codexBin: cfg.bin, timeoutMs: cfg.sessionTimeoutMs })
      const control = controlDigest(codexCfg)
      code = await runChild({ bin: process.execPath, repo, logFile, timeoutMs: qaLoopTimeoutMs(hostTimeoutMs, cfg.sessionTimeoutMs), pidFile: files.session, args: [cfg.qaLoopCli, '--args-file', argsFile], env: buildEnv() })
      qaCost = 'tokens not metered by the QA loop'
      // Before the host commit or any setAside: either would run a planted hook or config.
      const tampered = controlChanges(codexCfg, control)
      if (tampered.length) {
        return end(EXIT.gitState, 'failed', `the final QA changed git control files (${tampered.map(f => f.replace(/^.*\/\.git\//, '.git/')).join(', ')}); nothing was committed or landed, its work is left on ${branch} as it is, and no other provider is tried: a person must look`)
      }
      const qa = code === 0 ? readQaReport(readText(logFile)) : null
      if (qa) {
        writeJson(files.finalQa, { status: qa.status, reason: typeof qa.reason === 'string' ? qa.reason : '', touched: Array.isArray(qa.touched) ? qa.touched : [] })
        if (qa.status === 'done' && Array.isArray(qa.touched) && qa.touched.length) {
          const kept = restoreFrozenTests(repo, integration, frozenFiles(ledger), qa.touched)
          if (!kept.ok) log(`final QA: ${kept.message}`)
          if (kept.restored.length) log(`final QA: put back ${kept.restored.length} frozen test(s) it changed: ${kept.restored.join(', ')}; the driver's checks judge the rest of the fix against them`)
          const made = kept.touched.length
            ? hostCommit(repo, 'final: QA fixes', `Fixed by the native QA loop on Codex (invocation ${qa.invocationId}). Committed by the driver.`, kept.touched)
            : { ok: true, committed: false }
          // A failed commit leaves the tree dirty, which the driver's own checks below report.
          if (!made.ok) log(`final QA: ${made.message}`)
        }
      }
    } else {
      code = await runClaude({
        bin: cfg.bin, repo, logFile, timeoutMs: cfg.sessionTimeoutMs, pidFile: files.session,
        args: sliceArgs({ prompt: finalQaPrompt({ repo, base, reportFile: files.finalQa, configDir: CONFIG_DIR }), model: cfg.model, settingsFile: files.settings }),
        env: buildEnv({ ...NO_BG_CEILING, HARNESS_BUILD_ACTIVE: '1', HARNESS_BUILD_GUARD: files.guard, HARNESS_BUILD_STOP_FAILURE: files.stopFailure }),
      })
      qaCost = charge(logFile)
    }
    if (stopping) { setAside(repo, branch, integration, attempt, log); return end(EXIT.stopped, 'stopped', `stopped by request during the final QA (${qaCost}); every slice stays landed`) }
    const report = qaReport(files.finalQa)
    if (!report && codex) {
      setAside(repo, branch, integration, attempt, log)
      const why = readQaError(readText(`${logFile}.stderr`))
      return await failed(EXIT.brake, 'braked', `the final QA (the native QA loop) did not complete (exit ${code}${why ? `, ${why}` : ''}); every slice stays landed and no other provider is tried: fix the cause, then run /build-app resume to retry it`)
    }
    if (!report) {
      setAside(repo, branch, integration, attempt, log)
      const verdict = sessionVerdict(logFile, files.stopFailure)
      const byKind = { billing: EXIT.billing, auth: EXIT.auth, usage_limit: EXIT.limitTooFar, transient: EXIT.apiDown }
      return await failed(byKind[verdict.kind] || EXIT.brake, verdict.kind === 'normal' ? 'braked' : 'paused', `the final QA session wrote no report (exit ${code}, ${qaCost}${verdict.message ? `, ${verdict.message}` : ''}); every slice stays landed: run /build-app resume to retry it`)
    }
    const checks = sliceChecks({ repo, integration, branch, sliceId: 'final', frozen: frozenFiles(ledger), verifyCommand: cfg.verifyCommand, allowEmpty: true })
    if (checksCutOff(await stopRequested(), checks)) {
      setAside(repo, branch, integration, attempt, log)
      return end(EXIT.stopped, 'stopped', `stopped by request during the checks of the final QA (${qaCost}${foundBy(checks)}); every slice stays landed`)
    }
    if (report.status !== 'done' || checks.problems.length) {
      setAside(repo, branch, integration, attempt, log)
      return await failed(EXIT.brake, 'braked', `the final QA did not pass (${qaCost}; ${report.status}${report.reason ? `: ${report.reason}` : ''}${foundBy(checks)}); every slice stays landed`)
    }
    if (!(git(repo, ['checkout', '-q', integration]).ok && git(repo, ['merge', '-q', '--ff-only', branch]).ok)) return await failed(EXIT.gitState, 'failed', `the final QA fixes could not be fast-forwarded onto ${integration}`)
    git(repo, ['branch', '-q', '-D', branch])
    const fixes = git(repo, ['log', '--format=%s', `${base}..${integration}`]).stdout.split('\n').filter(s => s.startsWith('final: ')).length
    const qaLine = `The QA graph ran once over the whole branch against \`${base}\`: ${report.reason || 'done'}${fixes ? ` (${fixes} fix commit${fixes > 1 ? 's' : ''})` : ' (nothing to fix)'}.`
    log(`${qaLine} (${qaCost})`)
    if (await stopRequested()) return end(EXIT.stopped, 'stopped', 'stopped by request after the final QA; nothing was pushed')
    let huntLine = null
    if (cfg.bughunt) {
      const hunt = await runHunt(base)
      if (hunt.ended) return hunt.ended
      huntLine = hunt.line
      if (await stopRequested()) return end(EXIT.stopped, 'stopped', 'stopped by request after the bug hunt; nothing was pushed')
    }
    if (noPr) return end(EXIT.done, 'done', `every slice landed on ${integration}, the final QA passed${cfg.bughunt ? ', and the bug hunt ran' : ''}; --no-pr, so nothing was pushed`)
    let pr
    try {
      pr = await pushAndOpenPr({ repo, integration, base, gh: cfg.gh, stopRequested, title: `${app}: built from the backlog`, body: prBody(backlog, ledger, qaLine, huntLine, cfg.backend) })
    } catch (e) {
      if (e.stopped) return end(EXIT.stopped, 'stopped', `stopped by request: every slice landed and the final QA passed, but ${e.message}; run /build-app resume to go on`)
      return await failed(EXIT.pr, 'failed', `every slice landed and the final QA passed, but ${e.message}; push ${integration} and open the PR by hand, or run /build-app resume`)
    }
    return end(EXIT.done, 'done', `every slice landed on ${integration}, the final QA passed, and the PR is open: ${pr}`, { pr })
  }

  try {
    // ----- preflight -----
    if (!git(repo, ['rev-parse', '--verify', '-q', `refs/heads/${integration}`]).ok) return await failed(EXIT.preflight, 'failed', `preflight: no branch ${integration}; approve the backlog with /blueprint first`)
    const read = readBacklogAt(repo, integration)
    backlog = read.backlog
    const { problems } = read
    if (problems.length) return await failed(EXIT.preflight, 'failed', `preflight: the backlog on ${integration} does not pass its check: ${problems.join('; ')}`)
    if (backlog.app !== app) return await failed(EXIT.preflight, 'failed', `preflight: the backlog on ${integration} is for ${JSON.stringify(backlog.app)}, not ${app}`)
    if (git(repo, ['status', '--porcelain']).stdout.trim()) return await failed(EXIT.preflight, 'failed', 'preflight: the working tree has uncommitted changes; commit or stash them first')
    const found = run('bash', ['-c', `command -v ${JSON.stringify(cfg.bin)}`])
    if (!found.ok) return await failed(EXIT.preflight, 'failed', `preflight: ${cfg.bin} not found`)
    // The native QA loop and bug hunt take the provider binary as an absolute path, so a bare name found on
    // PATH (the default `codex`) is resolved once here and used everywhere after.
    const resolvedBin = found.stdout.trim().split('\n')[0]
    if (!resolvedBin.startsWith('/')) return await failed(EXIT.preflight, 'failed', `preflight: ${cfg.bin} does not resolve to an executable file (command -v printed ${JSON.stringify(resolvedBin)})`)
    cfg.bin = resolvedBin
    try { ledger = readLedger(files.ledger) } catch (e) { return await failed(EXIT.preflight, 'failed', `preflight: ${e.message}`) }
    const reconciled = reconcile(repo, integration, backlog, ledger, log)
    if (reconciled !== ledger) { ledger = reconciled; writeLedger(files.ledger, ledger) }
    // One provider from the first session to the PR: a bare `run` never resumes a build on the other one.
    let recorded = null
    try { recorded = JSON.parse(readFileSync(files.backend, 'utf8')).backend } catch { recorded = Object.keys(ledger.slices || {}).length ? 'claude' : null }
    if (recorded && recorded !== cfg.backend) return await failed(EXIT.preflight, 'failed', `preflight: ${app} was started on ${recorded}; run it with --backend ${recorded}. The driver never switches providers or falls back to the other one mid-build`)
    const before = ledger
    if (codex) ledger = withOldRefusal(files.refusal, backlog, ledger, log)
    if (ledger !== before) writeLedger(files.ledger, ledger)
    if (!recorded) writeJson(files.backend, { backend: cfg.backend })
    if (!codex) writeJson(files.settings, sessionSettings(join(HERE, 'hooks')))
    log(`building ${app}${codex ? " on codex" : ""}: ${backlog.slices.length} slice(s), ${backlog.slices.filter(s => sliceState(ledger, s.id).status === 'done').length} already landed`)

    let transient = 0
    let limitWaitedMs = 0
    for (;;) {
      if (await stopRequested()) return end(EXIT.stopped, 'stopped', 'stopped by request; finished slices stay landed')
      const why = brake(backlog, ledger)
      if (why) return await failed(EXIT.brake, 'braked', `brake: ${why}`)
      const slice = nextSlice(backlog, ledger)
      // Awaited here: the lock and the signal handlers go when this function ends.
      if (!slice) return await finishRun()

      // A fresh branch from integration for every attempt. One left by a driver
      // that died mid-attempt is kept first, never reset.
      const branch = `slice/${slice.id}`
      const stamp = freshBranch(slice.id, branch)
      if (!stamp) return await failed(EXIT.gitState, 'failed', `could not create ${branch} from ${integration}`)
      rmSync(files.devLedger, { force: true })
      rmSync(files.stopFailure, { force: true })
      writeJson(files.guard, { repo, frozen: frozenFiles(ledger) })
      const attempt = `${slice.id}-${stamp}`
      const logFile = join(logs, `${attempt}.jsonl`)
      const prompt = codex ? `a Codex session for ${slice.id}` : `/dev --slice ${slice.id} --base ${integration} --unattended`
      const reportFile = join(logs, `${attempt}.report.json`)
      status({ state: 'running', slice: slice.id, message: `building ${slice.id}: ${slice.title}`, log: logFile })
      log(`${slice.id}: ${slice.title} (${prompt})`)
      let code, cost, controlBefore
      if (codex) {
        controlBefore = controlDigest(codexCfg)
        code = await runSliceSession({
          config: codexCfg, logFile, reportFile, pidFile: files.session,
          prompt: slicePrompt({ backlog, ledger, sliceId: slice.id }), rules: sliceRules({ sliceId: slice.id, frozen: frozenFiles(ledger) }),
        })
        cost = chargeTokens(logFile)
      } else {
        code = await runClaude({
          bin: cfg.bin, repo, logFile, timeoutMs: cfg.sessionTimeoutMs, pidFile: files.session,
          args: sliceArgs({ prompt, model: cfg.model, settingsFile: files.settings }),
          env: buildEnv({ ...NO_BG_CEILING, HARNESS_BUILD_ACTIVE: '1', HARNESS_BUILD_GUARD: files.guard, HARNESS_BUILD_STOP_FAILURE: files.stopFailure }),
        })
        cost = charge(logFile)
      }
      const report = devReport(codex ? reportFile : files.devLedger)
      const verdict = codex ? codexVerdict(logFile) : sessionVerdict(logFile, files.stopFailure)
      // Recorded before anything that can end the run: a declined slice is never sent there again.
      if (verdict.kind === 'provider_refusal') {
        ledger = recordOutcome(ledger, slice.id, { kind: 'declined', provider: cfg.backend })
        writeLedger(files.ledger, ledger)
      }
      // Checked before anything else touches the repo: setAside commits and checks out, which a planted hook or
      // config would run. The work stays where it is, for a person.
      if (codex && controlChanges(codexCfg, controlBefore).length) {
        return end(EXIT.gitState, 'failed', `${slice.id}: the Codex session changed git control files (${controlChanges(codexCfg, controlBefore).map(f => f.replace(/^.*\/\.git\//, '.git/')).join(', ')}); nothing was committed or landed, its work is left on ${branch} as it is, and no other provider is tried: a person must look`)
      }
      // A declined slice is never an escalated attempt: that path re-plans and sends it again. It stays open; the others go on.
      if (verdict.kind === 'provider_refusal') {
        setAside(repo, branch, integration, attempt, log)
        log(`${slice.id}: ${cfg.backend} declined this slice (${cost}); it is not sent there again and stays open to another provider. It and its dependents wait, the rest keep building`)
        notify(`${slice.id} was declined by ${cfg.backend}; it stays open to another provider`)
        transient = 0
        limitWaitedMs = 0
        continue
      }
      if (stopping) { setAside(repo, branch, integration, attempt, log); return end(EXIT.stopped, 'stopped', `stopped by request during ${slice.id} (${cost}); its work is kept on attempt/${attempt}`) }
      // A session that ended on the API, not on its own work, is not counted.
      if (!report && verdict.kind !== 'normal') {
        setAside(repo, branch, integration, attempt, log)
        if (verdict.kind === 'billing') return await failed(EXIT.billing, 'failed', `spend or credit limit (${verdict.message}); the driver never spends past a limit`)
        if (verdict.kind === 'auth') return await failed(EXIT.auth, 'failed', `authentication problem (${verdict.message}); log in again, then resume`)
        if (verdict.kind === 'transient') {
          // An outage is never the slice's failure: past the retries, pause uncounted.
          if (transient >= cfg.maxTransientRetries) return await failed(EXIT.apiDown, 'paused', `the API stayed overloaded after ${cfg.maxTransientRetries} retries (${verdict.message}); run /build-app resume later`)
          transient += 1
          log(`${slice.id}: API overloaded or server error (${verdict.message}); waiting ${cfg.transientWaitMinutes} min, retry ${transient}/${cfg.maxTransientRetries}, not counted`)
          await sleepMs(cfg.transientWaitMinutes * 60_000)
          continue
        }
        if (verdict.kind === 'usage_limit') {
          const resetAt = parseResetTime(verdict.message)
          const plan = planLimitWait({ resetAt, maxWaitHours: cfg.maxLimitWaitHours - limitWaitedMs / 3_600_000, marginMinutes: cfg.marginMinutes, probeEveryMinutes: cfg.probeMinutes })
          log(`${slice.id}: usage limit (${verdict.message || 'no message'}); not counted`)
          if (plan.action === 'give_up') return await failed(EXIT.limitTooFar, 'paused', `the usage limit resets around ${plan.resumeAt.toISOString()}, past the ${cfg.maxLimitWaitHours} h wait cap; run /build-app resume after it`)
          status({ state: 'waiting', slice: slice.id, message: `usage limit; retrying ${slice.id}${plan.resumeAt ? ` after ${plan.resumeAt.toISOString()}` : ' when a probe succeeds'}` })
          if (plan.action === 'wait') {
            log(`waiting until ${plan.resumeAt.toISOString()}, then retrying ${slice.id}`)
            limitWaitedMs += plan.waitMs
            await sleepMs(plan.waitMs)
          } else if (!stopping) {
            const waited = await probeUntilAvailable({
              bin: cfg.bin, repo, probeLog: files.probe, probeMinutes: cfg.probeMinutes, maxWaitHours: cfg.maxLimitWaitHours, marginMinutes: cfg.marginMinutes, sleepMs, log, stopped: () => stopping,
              ...(codex ? { probe: () => runProbeSession({ config: codexCfg, logFile: files.probe }), readProbe: readCodexResult } : {}),
            })
            limitWaitedMs += waited.ms
            if (waited.refused) {
              // Never probed again in this run. The slice itself was not declined, so it stays pending.
              return await failed(EXIT.brake, 'braked', `${slice.id}: ${cfg.backend} declined the usage-limit probe, so the driver cannot tell when usage is back. The slice itself was not declined and stays pending; its work is kept on attempt/${attempt}`)
            }
            if (!waited.ok && !stopping) return await failed(EXIT.limitTooFar, 'paused', `usage still unavailable after ${cfg.maxLimitWaitHours} h of probing; run /build-app resume later`)
          }
          continue
        }
      }
      transient = 0
      limitWaitedMs = 0

      // On Codex the driver commits what the session left, once it reported done; the checks below judge the result.
      const hostProblems = []
      if (codex && report && report.status === 'done') {
        const made = hostCommit(repo, `${slice.id}: ${slice.title}`, 'Built unattended by /build-app on Codex; committed by the driver after the session reported done.')
        if (!made.ok) hostProblems.push(made.message)
      }
      const checks = sliceChecks({ repo, integration, branch, sliceId: slice.id, frozen: frozenFiles(ledger), verifyCommand: cfg.verifyCommand })
      checks.problems.unshift(...hostProblems)
      // Checks that the stop cut off neither land the slice nor count as a failed attempt.
      if (report?.status === 'done' && checksCutOff(await stopRequested(), checks)) {
        setAside(repo, branch, integration, attempt, log)
        return end(EXIT.stopped, 'stopped', `stopped by request during the checks of ${slice.id} (${cost}${foundBy(checks)}); its work is kept on attempt/${attempt}`)
      }
      const outcome = outcomeOf(report, checks, codex ? 'the Codex session' : '/dev')
      ledger = recordOutcome(ledger, slice.id, outcome)
      if (outcome.kind === 'landed') {
        const landed = git(repo, ['checkout', '-q', integration]).ok && git(repo, ['merge', '-q', '--ff-only', branch]).ok
        if (!landed) return await failed(EXIT.gitState, 'failed', `${slice.id} passed its checks but could not be fast-forwarded onto ${integration}; nothing was recorded`)
        // A crash right here is repaired by reconcile() on the next run.
        writeLedger(files.ledger, ledger)
        git(repo, ['branch', '-q', '-D', branch])
        log(`${slice.id}: landed (exit ${code}, ${cost}); froze ${outcome.frozen.length} test file(s)`)
        notify(`${slice.id} landed`)
      } else {
        writeLedger(files.ledger, ledger)
        setAside(repo, branch, integration, attempt, log)
        const s = sliceState(ledger, slice.id)
        if (outcome.kind === 'needs-human') {
          log(`${slice.id}: needs a human (${cost}; ${outcome.questions.join(' | ')}); it and its dependents wait, the rest keep building`)
          notify(`${slice.id} needs a human: ${outcome.questions.join(' | ')}`)
        } else {
          log(`${slice.id}: escalated (exit ${code}, ${cost}): ${outcome.reason}${s.stuck ? '; stuck after its re-plan, blocked' : s.replan ? '; next attempt re-plans from scratch' : ''}`)
          if (s.stuck) notify(`${slice.id} is stuck after its re-plan and blocked; it and its dependents wait`)
        }
      }
    }
  } catch (e) {
    if (!e.unsaved) throw e
    return await failed(EXIT.gitState, 'failed', `the work of attempt ${e.unsaved.attempt} could not be saved (${e.message}); it is left on ${e.unsaved.branch} as it is: a person must look`)
  } finally {
    rmSync(files.pid, { force: true })
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
  }
}

// An older driver stopped the whole build with provider-refusal.json. Only the slice it names was declined: that one is
// recorded in the ledger and the build goes on. A refused usage-limit probe (`during`) declined no slice.
function withOldRefusal(file, backlog, ledger, log) {
  if (!existsSync(file)) return ledger
  let old = null
  try { old = JSON.parse(readFileSync(file, 'utf8')) } catch { old = null }
  const known = backlog.slices.some(s => s.id === old?.slice)
  if (!known) log(`${file} names no slice of this backlog; the build goes on, but a slice declined earlier may not be known`)
  if (!known || old.during || sliceState(ledger, old.slice).status !== 'pending') return ledger
  log(`${old.slice}: codex declined this slice in an earlier run; it is not sent there again and stays open to another provider`)
  return recordOutcome(ledger, old.slice, { kind: 'declined', provider: 'codex' })
}

// Whether the stop may have cut the driver's own verify off. What Git found before it, such as a changed frozen test, stays true.
const checksCutOff = (requested, checks) => checks.verify !== null && cutOff(requested, [checks.verify])

// What the driver's own checks found, for a message.
const foundBy = checks => checks.problems.length ? `; the driver's checks: ${checks.problems.join('; ')}` : ''

// Keeps a failed attempt for a human to read and leaves the tree on integration,
// clean: uncommitted work is committed onto attempt/<id>, never discarded. Throws when Git cannot save it: then it stays
// where it is.
function setAside(repo, branch, integration, attempt, log) {
  const save = (args, options = []) => {
    const r = git(repo, [...options, ...args])
    if (!r.ok) throw Object.assign(new Error(`git ${args[0]} failed: ${tail(r.out, 3) || r.error || `exit ${r.status}`}`), { unsaved: { attempt, branch } })
    return r.stdout.trim()
  }
  if (save(['status', '--porcelain'])) {
    save(['add', '-A'])
    save(['commit', '-q', '--no-verify', '--allow-empty', '-m', `build-app: uncommitted work of attempt ${attempt}`], commitIdentity(repo))
  }
  if (save(['rev-list', '--count', `${integration}..HEAD`]) !== '0') {
    save(['branch', '-q', '-f', `attempt/${attempt}`, 'HEAD'])
    log(`kept the attempt on attempt/${attempt}`)
  }
  git(repo, ['checkout', '-q', '-f', integration])
  git(repo, ['branch', '-q', '-D', branch])
}

function parseArgs(argv) {
  const [cmd, ...rest] = argv
  const opts = { answers: [], noPr: null }
  for (let i = 0; i < rest.length; i += 1) {
    const flag = rest[i]
    if (flag === '--no-pr' || flag === '--pr') {
      if (opts.noPr !== null) return null
      opts.noPr = flag === '--no-pr'
      continue
    }
    if (!['--repo', '--app', '--slice', '--answer', '--backend'].includes(flag) || rest[i + 1] === undefined) return null
    if (flag === '--backend' && (opts.backend !== undefined || !['claude', 'codex'].includes(rest[i + 1]))) return null
    if (flag === '--answer') opts.answers.push(rest[i + 1])
    else opts[flag.slice(2)] = rest[i + 1]
    i += 1
  }
  if (!['run', 'status', 'stop', 'resume', 'unblock'].includes(cmd) || !opts.repo || !opts.app || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(opts.app)) return null
  if ((opts.noPr !== null || opts.backend !== undefined) && cmd !== 'run') return null
  if ((cmd === 'unblock') !== (opts.slice !== undefined || opts.answers.length > 0)) return null
  if (cmd === 'unblock' && (!/^S[1-9]\d*$/.test(opts.slice || '') || !opts.answers.length)) return null
  return { cmd, repo: opts.repo, app: opts.app, noPr: opts.noPr, backend: opts.backend, slice: opts.slice, answers: opts.answers }
}

// resume and unblock change the ledger, so the driver must not be running.
function changeLedger(state, change) {
  if (isOurs(readPid(join(state, 'driver.pid')), 'driver.mjs')) { console.error('driver: the driver is running; stop it first'); return EXIT.locked }
  const file = join(state, 'ledger.json')
  if (!existsSync(file)) { console.error(`driver: no build ledger at ${file}; is the app slug right?`); return 1 }
  try {
    const next = change(readLedger(file))
    writeLedger(file, next)
    return 0
  } catch (e) {
    console.error(`driver: ${e.message}`)
    return 1
  }
}

export async function main(argv) {
  const a = parseArgs(argv)
  if (!a) {
    console.error('usage: driver.mjs run|status|stop|resume --repo <path> --app <slug> [--no-pr|--pr] [--backend claude|codex]: run only | unblock --repo <path> --app <slug> --slice S<n> --answer <text>...')
    return 2
  }
  let state
  try { state = stateDirOf(a.repo, a.app) } catch (e) { console.error(`driver: ${e.message}`); return EXIT.preflight }
  if (a.cmd === 'run') {
    let backend
    // No --backend: the app the user is in (Codex CLI or Claude Code) decides, claude when neither is detected.
    // A build recorded on the other provider is still refused at preflight (never a silent switch).
    try { backend = a.backend ?? detectHostProvider({ env: process.env }).provider } catch (e) { console.error(`driver: ${e.message}`); return 2 }
    return runDriver({ ...a, backend })
  }
  if (a.cmd === 'resume') {
    const code = changeLedger(state, resume)
    if (!code) console.log(`resume: the brake counters for ${a.app} start over; blocked slices stay blocked until unblocked`)
    return code
  }
  if (a.cmd === 'unblock') {
    const code = changeLedger(state, l => unblock(l, a.slice, a.answers))
    if (!code) console.log(`unblock: ${a.slice} gets a fresh plan with the answers; run the driver to build it`)
    return code
  }
  if (a.cmd === 'status') {
    const file = join(state, 'status.json')
    if (!existsSync(file)) { console.log(JSON.stringify({ app: a.app, state: 'never run' })); return 0 }
    let s
    try { s = JSON.parse(readFileSync(file, 'utf8')) } catch (e) { console.error(`driver: ${file} is not valid JSON: ${e.message}`); return 1 }
    // A killed driver (SIGKILL, reboot) never wrote its last status.
    if (['running', 'waiting'].includes(s.state) && !isOurs(Number(s.pid), 'driver.mjs')) {
      s = { ...s, state: 'stale', message: `the driver (pid ${s.pid}) is gone; it was: ${s.message}. /build-app resume continues` }
    }
    console.log(JSON.stringify(s, null, 2))
    return 0
  }
  const pid = readPid(join(state, 'driver.pid'))
  if (!isOurs(pid, 'driver.mjs')) { console.log(`no driver is running for ${a.app}`); return 0 }
  process.kill(pid, 'SIGTERM')
  console.log(`asked the driver (pid ${pid}) to stop; it ends the running session first`)
  return 0
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code })
}
