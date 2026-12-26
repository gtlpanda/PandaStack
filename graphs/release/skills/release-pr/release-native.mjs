#!/usr/bin/env node
// The /release-pr stage CLI on the native runtime (spec/contracts/codex-parity-cp-08.md).
//
//   node release-native.mjs <verb> --args-file <absolute path>
//
// What a Codex session drives for SKILL.md. `docs`, `ready`, `land` and `verify` each run
// one release-flow stage on Codex leaves through the CP-02e graph host and save its ledger
// to <git-dir>/harness-release/<pr>/ledger.json; `approve` records the human's approval
// for one exact head, or with policy:true the merge policy's (merge-facts.mjs and merge-policy.mjs
// judge the PR in code, at that head, before anything is saved). `policy-merge` merges a policy
// approval with no leaf and on either runtime: it judges the PR again, runs one fixed `gh pr merge`
// and appends the authoritative record <git-common-dir>/pandastack/policy-merges.jsonl. The session
// asks the approval question in chat and does the commits, the push and every wait; this CLI never
// commits or pushes, and merges only in `policy-merge`.
//
// Safety, held here and not left to the session:
//   - `land` runs only with an approval that `approve` saved for the head the last `ready`
//     stage reported (the graph then re-checks that head on GitHub: a moved head is stale);
//   - the merger leaf is dispatched at most once per pull request, ever: the marker
//     merge-attempt.json is created (O_EXCL) immediately before its dispatch and never
//     removed, so a failed, timed-out or unknown merge is never retried by this CLI (a later
//     `land` only reads the state back: an already merged pull request is reported, not merged);
//   - `policy-merge` merges only a policy approval, under the same marker, only when the policy judges the
//     PR eligible again at that head, with an argument list fixed here (never --admin or --auto) and no shell;
//   - no provider fallback: a refused or failed leaf is an `escalate` ledger.
//
// stdout on exit 0 is one JSON line, the report. On failure stdout is empty and stderr
// is one JSON line, {"error":"<CODE>"}: never a path, a prompt, a completion, the leaf
// environment or the args file. Wiring proof, not runtime certification.
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeSync,
} from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runGraphHost } from '../../../../core/skills/native-runtime/graph-host.mjs'
import { createCodexProvider } from '../../../../core/skills/native-runtime/codex-provider.mjs'
import { failedCompletion } from '../../../../core/skills/native-runtime/completion.mjs'
import { collectFacts, defaultGh } from './merge-facts.mjs'
import { evaluate } from './merge-policy.mjs'
import { gitEnv } from '../../../hunt/skills/bughunt/git-env.mjs'

const WORKFLOW_ID = 'release-flow'
const OFFERING_ID = 'release-pr'
const MERGER_ROLE = 'merger'
const HOST_KEYS = ['installationRoot', 'codexBin', 'env', 'timeoutMs']
const VERBS = Object.freeze({
  docs: { allowed: ['repo', 'pr', ...HOST_KEYS], required: ['repo', 'pr', ...HOST_KEYS] },
  ready: { allowed: ['repo', 'pr', ...HOST_KEYS], required: ['repo', 'pr', ...HOST_KEYS] },
  approve: { allowed: ['repo', 'pr', 'head', 'base', 'policy'], required: ['repo', 'pr', 'head', 'base'] },
  land: { allowed: ['repo', 'pr', ...HOST_KEYS], required: ['repo', 'pr', ...HOST_KEYS] },
  verify: { allowed: ['repo', 'pr', ...HOST_KEYS, 'verifyRound', 'prior'], required: ['repo', 'pr', ...HOST_KEYS] },
  'policy-merge': { allowed: ['repo', 'pr'], required: ['repo', 'pr'] },
})
const FILES = Object.freeze({ ledger: 'ledger.json', approval: 'approval.json', attempt: 'merge-attempt.json',
  merged: 'merge.json', runs: 'native-runs' })
const MAX_PATH_BYTES = 4096
const CONTROL = /[\x00-\x1f\x7f-\x9f]/
const MAX_ARGS_BYTES = 1048576
const MIN_TIMEOUT_MS = 1001 // CP-02b: timeoutMs must exceed its default grace (500) plus its 500 ms settle margin
const MAX_TIMEOUT_MS = 86400000
const GIT_TIMEOUT_MS = 10000
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/
const GIT_OID = /^[0-9a-f]{7,64}$/
const FULL_OID = /^[0-9a-f]{40}$/
const REF_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/

// ---------------------------------------------------------------- errors

class Refusal extends Error {
  constructor(code, exit) {
    super(`Release native: ${code}.`)
    this.code = code
    this.exit = exit
  }
}
const refuse = (code, exit) => new Refusal(code, exit)
const isAbsent = error => error?.code === 'ENOENT' || error?.code === 'ENOTDIR'

// ---------------------------------------------------------------- argv and args file

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
const isPathValue = value => typeof value === 'string' && Buffer.byteLength(value, 'utf8') <= MAX_PATH_BYTES &&
  !CONTROL.test(value) && isAbsolute(value)
const KEY_RULES = Object.freeze({
  repo: isPathValue, installationRoot: isPathValue, codexBin: isPathValue,
  pr: value => Number.isSafeInteger(value) && value > 0,
  env: value => isPlainObject(value) && Object.values(value).every(item => typeof item === 'string'),
  timeoutMs: value => Number.isSafeInteger(value) && value >= MIN_TIMEOUT_MS && value <= MAX_TIMEOUT_MS,
  head: value => typeof value === 'string' && GIT_OID.test(value),
  base: value => typeof value === 'string' && REF_NAME.test(value),
  verifyRound: value => Number.isSafeInteger(value) && value > 0,
  prior: value => Array.isArray(value) && value.every(isPlainObject),
  policy: value => value === true,
})

function readArgsFile(path) {
  let fd
  try {
    fd = openSync(path, 'r')
    const buffer = readFileSync(fd)
    if (buffer.length > MAX_ARGS_BYTES) throw new Error('too large')
    const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer))
    if (!isPlainObject(parsed)) throw new Error('not an object')
    return parsed
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

// argv is exactly: the verb, `--args-file`, the path. Runs before any git call or file access in the repository.
function parseInput(argv) {
  if (argv.length !== 3 || !Object.hasOwn(VERBS, argv[0]) || argv[1] !== '--args-file' || !isPathValue(argv[2])) {
    throw refuse('INVALID_ARGS', 1)
  }
  const verb = argv[0]
  const { allowed, required } = VERBS[verb]
  let args
  try { args = readArgsFile(argv[2]) } catch { throw refuse('INVALID_ARGS', 1) }
  if (!Object.keys(args).every(key => allowed.includes(key)) || !required.every(key => Object.hasOwn(args, key))) {
    throw refuse('INVALID_ARGS', 1)
  }
  for (const [key, value] of Object.entries(args)) if (!KEY_RULES[key](value)) throw refuse('INVALID_ARGS', 1)
  if (args.policy === true && !FULL_OID.test(args.head)) throw refuse('INVALID_ARGS', 1) // the policy judges one full head
  return { verb, args }
}

// ---------------------------------------------------------------- the repository and its state directory

const gitOut = (repo, ...gitArgs) => {
  const result = spawnSync('git', ['-C', repo, ...gitArgs], {
    env: gitEnv(), encoding: 'utf8', // no inherited GIT_*: a hook's GIT_DIR would name another repository
    shell: false, timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'],
  })
  if (result.error || result.status !== 0 || typeof result.stdout !== 'string') throw refuse('NOT_A_REPO', 2)
  return result.stdout.endsWith('\n') ? result.stdout.slice(0, -1) : result.stdout
}

// git's top level must be this exact directory. Returns { top, dir }: dir is <git-dir>/harness-release/<pr>.
function locate(repo, pr) {
  let real
  try { real = realpathSync(repo) } catch { throw refuse('NOT_A_REPO', 2) }
  const top = gitOut(repo, 'rev-parse', '--show-toplevel')
  if (top !== real) throw refuse('NOT_A_REPO', 2)
  const base = gitOut(top, 'rev-parse', '--path-format=absolute', '--git-path', 'harness-release')
  if (!isAbsolute(base)) throw refuse('NOT_A_REPO', 2)
  return { top, dir: join(base, String(pr)) }
}

function ensureDir(path) {
  try {
    mkdirSync(path, { recursive: true, mode: 0o700 })
    if (!lstatSync(path).isDirectory()) throw new Error('not a directory')
    chmodSync(path, 0o700)
  } catch { throw refuse('IO_ERROR', 3) }
}

// A state file as a parsed object, or null when absent. Anything unreadable is IO_ERROR.
function readState(dir, name) {
  let text
  try { text = readFileSync(join(dir, name), 'utf8') } catch (error) {
    if (isAbsent(error)) return null
    throw refuse('IO_ERROR', 3)
  }
  try {
    const value = JSON.parse(text)
    if (!isPlainObject(value)) throw new Error('not an object')
    return value
  } catch { throw refuse('IO_ERROR', 3) }
}

// Write through a unique 0600 temp file and a rename, so a state file is never half written.
function writeState(dir, name, value) {
  const final = join(dir, name)
  const temp = `${final}.tmp-${randomBytes(8).toString('hex')}`
  let fd
  try {
    fd = openSync(temp, 'wx', 0o600)
    writeSync(fd, `${JSON.stringify(value, null, 2)}\n`)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(temp, final)
  } catch {
    if (fd !== undefined) closeSync(fd)
    try { unlinkSync(temp) } catch { /* nothing to remove */ }
    throw refuse('IO_ERROR', 3)
  }
}

function removeState(dir, name) {
  try { unlinkSync(join(dir, name)) } catch (error) { if (!isAbsent(error)) throw refuse('IO_ERROR', 3) }
}

// ---------------------------------------------------------------- the host

function newInvocationId(verb) {
  const stamp = `${new Date().toISOString().slice(0, 19).replace(/[-:]/g, '')}Z`
  return `rel-${verb}-${stamp}-${randomBytes(4).toString('hex')}`
}

// The merge marker, created exclusively (O_EXCL) immediately before the merger is dispatched
// and never removed: the merge is attempted at most once per pull request. Returns false when
// a marker already exists or cannot be written, which refuses the dispatch.
function claimMergeAttempt(dir, record) {
  let fd
  try {
    fd = openSync(join(dir, FILES.attempt), 'wx', 0o600)
    writeSync(fd, `${JSON.stringify(record)}\n`)
    fsyncSync(fd)
    return true
  } catch { return false } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

// Wraps the Codex provider so the merger leaf is dispatched only if it wins the marker.
// A refused dispatch is a failed leaf the graph turns into an escalation; nothing is spawned.
function mergeGuardedProvider(inner, dir, attempt) {
  return Object.freeze({
    async runLeaf(request) {
      if (request?.agentType === MERGER_ROLE && !claimMergeAttempt(dir, attempt)) {
        return failedCompletion({ selection: request.selection, code: 'MERGE_ALREADY_ATTEMPTED', invocationId: `release:${request.callId}` })
      }
      return inner.runLeaf(request)
    },
  })
}

async function runHost(options) {
  const controller = new AbortController()
  const abort = () => controller.abort()
  process.on('SIGINT', abort)
  process.on('SIGTERM', abort)
  try { return await runGraphHost({ ...options, signal: controller.signal }) } finally {
    process.off('SIGINT', abort)
    process.off('SIGTERM', abort)
  }
}

function hostRefusal(outcome) {
  const valid = Number.isInteger(outcome?.exitCode) && outcome.exitCode >= 1 && outcome.exitCode <= 4 &&
    typeof outcome.error === 'string' && ERROR_CODE.test(outcome.error)
  return valid ? refuse(outcome.error, outcome.exitCode) : refuse('IO_ERROR', 3)
}

// One release-flow stage. Returns the host's result (the ledger).
async function runStage(verb, top, dir, args, workflowArgs, attempt) {
  const invocationId = newInvocationId(verb)
  const runDir = join(dir, FILES.runs, invocationId)
  let inner
  try {
    inner = createCodexProvider({ codexBin: args.codexBin, cwd: top, env: args.env, runDir: join(runDir, 'provider') })
  } catch { throw refuse('INVALID_ARGS', 1) }
  ensureDir(join(dir, FILES.runs))
  const provider = attempt === null ? inner : mergeGuardedProvider(inner, dir, attempt)
  const outcome = await runHost({ installationRoot: args.installationRoot, workflowId: WORKFLOW_ID, offeringId: OFFERING_ID,
    invocationId, args: { repo: top, pr: args.pr, stage: verb, ...workflowArgs }, runDir, timeoutMs: args.timeoutMs,
    maxConcurrentSubagents: 1, provider })
  if (outcome?.exitCode !== 0) throw hostRefusal(outcome)
  if (!isPlainObject(outcome.result) || typeof outcome.result.status !== 'string') throw refuse('INVALID_RESULT', 3)
  return { ledger: outcome.result, invocationId }
}

// ---------------------------------------------------------------- the verbs

// A stage that reads the pull request. A new reading makes any earlier approval stale, so it is removed.
async function readStage(verb, top, dir, args) {
  removeState(dir, FILES.approval)
  return runStage(verb, top, dir, args, {}, null)
}

// The merge policy's verdict for PR pr at exactly head into base, read from GitHub and git now. Returns
// { method, factsSha256, checkedAt } when eligible, else throws the refusal: POLICY_UNREADABLE (exit 3) when a fact
// cannot be read, HEAD_MISMATCH or NOT_ELIGIBLE (exit 2). Why it is not eligible is never printed here:
// `merge-facts.mjs check` shows it.
function judge(top, gh, { pr, head, base }) {
  let facts, policyResult
  try { ({ facts, policyResult } = collectFacts({ repo: top, pr, gh })) } catch { throw refuse('POLICY_UNREADABLE', 3) }
  if (facts.pr.headRefOid !== head || facts.pr.baseRefName !== base) throw refuse('HEAD_MISMATCH', 2)
  const verdict = evaluate(facts, policyResult)
  if (!verdict.eligible) throw refuse('NOT_ELIGIBLE', 2)
  return { method: verdict.method, factsSha256: createHash('sha256').update(JSON.stringify(facts)).digest('hex'), checkedAt: new Date().toISOString() }
}

// The approval held now, or null when the file holds none that can be read (a policy approve then replaces it).
function heldApproval(dir) {
  try { return readState(dir, FILES.approval) } catch { return null }
}

// A person's approval of exactly this pr, head and base.
const isPersonApproval = (held, { pr, head, base }) => held !== null && held.by === undefined && held.pr === pr && held.head === head && held.base === base

// Saves the approval for one exact head. Only for the head and base the last `ready` stage reported.
// A person's approval is { pr, head, base }; the policy's adds by: 'policy' and is saved only when eligible.
// An approval is replaced only by one at least as strong: a policy approve keeps a person's approval of the
// same head (and judges nothing), so `land` still merges it.
function approve(top, dir, args) {
  const ledger = readState(dir, FILES.ledger)
  if (ledger === null || ledger.stage !== 'ready' || ledger.status !== 'ready-to-merge' || ledger.pr !== args.pr) {
    throw refuse('NOT_READY', 2)
  }
  if (ledger.head !== args.head || ledger.base !== args.base) throw refuse('HEAD_MISMATCH', 2)
  if (readState(dir, FILES.attempt) !== null) throw refuse('MERGE_ALREADY_ATTEMPTED', 2)
  if (args.policy === true) {
    const kept = { approved: true, head: args.head, by: 'person', kept: true }
    if (isPersonApproval(heldApproval(dir), args)) return kept
    judge(top, defaultGh(top), args)
    // Judging takes seconds of gh calls: a person who approved meanwhile keeps the approval. (Read again just
    // before the write; there is no lock, so an approval in the last instant before the rename still loses.)
    if (isPersonApproval(heldApproval(dir), args)) return kept
    writeState(dir, FILES.approval, { pr: args.pr, head: args.head, base: args.base, by: 'policy' })
    return { approved: true, head: args.head, by: 'policy' }
  }
  writeState(dir, FILES.approval, { pr: args.pr, head: args.head, base: args.base })
  return { approved: true, head: args.head }
}

// The merge. Needs the saved approval. It may be run again after a merge attempt only to read the
// state back: the graph reports a pull request that is already MERGED without calling the merger,
// and mergeGuardedProvider refuses every later merger dispatch, so a second merge cannot start.
async function land(top, dir, args) {
  const approval = readState(dir, FILES.approval)
  if (approval === null || approval.pr !== args.pr) throw refuse('NO_APPROVAL', 2)
  // A policy approval is merged by `policy-merge`, with no leaf: the code that judged it makes the merge.
  if (approval.by !== undefined) throw refuse('USE_POLICY_MERGE', 2)
  const attempt = { pr: args.pr, head: approval.head, base: approval.base, at: new Date().toISOString() }
  const result = await runStage('land', top, dir, args, { approval: { pr: approval.pr, head: approval.head, base: approval.base } }, attempt)
  const { ledger } = result
  if (ledger.status === 'stale') removeState(dir, FILES.approval) // the old approval never carries over
  if (ledger.status === 'merged' && ledger.merge?.merge_sha) {
    writeState(dir, FILES.merged, { mergeSha: ledger.merge.merge_sha, targets: Array.isArray(ledger.targets) ? ledger.targets : [] })
  }
  return result
}

// ---------------------------------------------------------------- the policy merge

const UNKNOWN_MERGE = 'the merge may or may not have happened: read the pull request before anything else'
// The merge message body. Its trailers are a label for people and git log, never an authority: the record is.
const mergeBody = head => `Merged by the PandaStack merge policy at ${head}.\n\nPandaStack-Merged-By: policy/v1\nPandaStack-Policy-Head: ${head}\n`

// The policy's merge (merge-policy P7b). With no merge attempt yet, every check comes before the marker and any
// merge: the approval is the policy's for this PR, the last reading is the ready one for its head and base, and the
// policy judges the PR eligible again now (an unreadable fact keeps the approval; a refusal deletes it). Then the
// marker is claimed, gh merges that exact head with the method the policy judged, gh's answer is kept in the marker,
// and the PR is read back. After a policy attempt it only reads the PR back, as `land` does; after a person's, it refuses.
function policyMerge(top, dir, args) {
  const gh = defaultGh(top)
  const attempted = readState(dir, FILES.attempt)
  if (attempted !== null) {
    if (attempted.by !== 'policy' || attempted.pr !== args.pr || typeof attempted.head !== 'string' || !FULL_OID.test(attempted.head)) {
      throw refuse('MERGE_ALREADY_ATTEMPTED', 2)
    }
    return settle(top, dir, gh, attempted)
  }
  const approval = readState(dir, FILES.approval)
  if (approval === null || approval.pr !== args.pr) throw refuse('NO_APPROVAL', 2)
  if (approval.by !== 'policy') throw refuse('NOT_POLICY_APPROVAL', 2)
  const ready = readState(dir, FILES.ledger)
  if (ready === null || ready.stage !== 'ready' || ready.status !== 'ready-to-merge' || ready.pr !== args.pr ||
    ready.head !== approval.head || ready.base !== approval.base) throw refuse('NOT_READY', 2)
  let verdict
  try { verdict = judge(top, gh, approval) } catch (error) {
    if (error?.code !== 'POLICY_UNREADABLE') removeState(dir, FILES.approval) // a retry judges again anyway
    throw error
  }
  const attempt = { pr: args.pr, head: approval.head, base: approval.base, by: 'policy', ...verdict,
    at: new Date().toISOString(), targets: Array.isArray(ready.targets) ? ready.targets : [] }
  if (!claimMergeAttempt(dir, attempt)) throw refuse('MERGE_ALREADY_ATTEMPTED', 2)
  const merge = gh(['pr', 'merge', String(args.pr), '--match-head-commit', attempt.head, `--${attempt.method}`, '--body', mergeBody(attempt.head)])
  // gh exits 0 without merging when its own reading finds the PR already merged, with only this warning (gh 2.89.0
  // pkg/cmd/pr/merge/merge.go): then the merge is someone else's. The marker is replaced by rename, so it never vanishes.
  const done = { ...attempt, ghMerged: merge.ok && !/was already merged/.test(merge.error) }
  try { writeState(dir, FILES.attempt, done) } catch { /* a rerun then cannot show this merge was the policy's */ }
  return settle(top, dir, gh, done)
}

// Reads the PR back after a policy merge attempt and saves the outcome. MERGED at the attempted head and base is
// `merged` (merge.json for verify); it is recorded only when gh confirmed that this attempt merged it. Anything else
// is `escalate`. A state write that fails here exits 3 (IO_ERROR); the marker makes a rerun read the PR back again.
function settle(top, dir, gh, attempt) {
  const view = gh(['pr', 'view', String(attempt.pr), '--json', 'state,mergeCommit,mergedAt,headRefOid,baseRefName'])
  let pr = null
  try { pr = view.ok ? JSON.parse(view.stdout) : null } catch { pr = null }
  const mergeSha = pr?.mergeCommit?.oid
  const targets = Array.isArray(attempt.targets) ? attempt.targets : []
  const ledger = { stage: 'land', status: 'escalate', reason: '', pr: attempt.pr, head: attempt.head, base: attempt.base,
    merge: null, targets, warnings: [] }
  let recorded = false
  const ours = attempt.ghMerged === true
  if (pr?.state === 'MERGED' && pr.headRefOid === attempt.head && pr.baseRefName === attempt.base && typeof mergeSha === 'string' && FULL_OID.test(mergeSha)) {
    Object.assign(ledger, { status: 'merged', reason: `merged as ${mergeSha}`, merge: { outcome: 'MERGED', merge_sha: mergeSha,
      by_this_attempt: ours, detail: ours ? 'merged by the merge policy' : 'merged, but gh did not confirm this policy merge made it' } })
    // The record first: a state write that fails after it leaves a rerun to read the merge back, with the record kept.
    if (ours) {
      recorded = appendRecord(top, { v: 1, pr: attempt.pr, base: attempt.base, head: attempt.head, mergeSha, method: attempt.method,
        checkedAt: attempt.checkedAt, mergedAt: typeof pr.mergedAt === 'string' ? pr.mergedAt : null, factsSha256: attempt.factsSha256 })
    }
    if (!recorded) ledger.warnings.push(ours ? 'the merge record could not be appended to pandastack/policy-merges.jsonl: this merge is not counted'
      : 'not recorded: gh failed, or found the pull request already merged, so this merge is not counted as the policy\'s')
    writeState(dir, FILES.merged, { mergeSha, targets })
  } else {
    const what = pr === null ? 'the pull request could not be read back'
      : pr.state !== 'MERGED' ? (ours ? `gh reported a merge, but the pull request is ${pr.state}` : 'gh pr merge did not merge')
        : pr.headRefOid !== attempt.head ? 'the pull request merged at another head'
          : pr.baseRefName !== attempt.base ? 'the pull request merged into another base' : 'GitHub gave no merge commit'
    ledger.reason = `${what}; ${UNKNOWN_MERGE}`
  }
  writeState(dir, FILES.ledger, ledger)
  return { status: ledger.status, file: FILES.ledger, stateDir: dir, recorded }
}

// Appends one line to <git-common-dir>/pandastack/policy-merges.jsonl, the authoritative record of the merges this
// code made (P10 counts these, never trailers), unless a line for the same pr, head and merge commit is there already.
// The merge already happened, so a failure returns false, never throws. Honest limit: anyone who can write the git
// directory can append a forged line.
function appendRecord(top, line) {
  let fd
  try {
    const dirPath = join(gitOut(top, 'rev-parse', '--path-format=absolute', '--git-common-dir'), 'pandastack')
    const file = join(dirPath, 'policy-merges.jsonl')
    ensureDir(dirPath)
    if (recordedAlready(file, line)) return true
    fd = openSync(file, 'a', 0o600)
    writeSync(fd, `${JSON.stringify(line)}\n`)
    fsyncSync(fd)
    return true
  } catch { return false } finally {
    if (fd !== undefined) try { closeSync(fd) } catch { /* the line is written and synced */ }
  }
}

// Whether the record file already has a line for line's pr, head and merge commit. Unparseable lines are skipped.
function recordedAlready(file, { pr, head, mergeSha }) {
  let text
  try { text = readFileSync(file, 'utf8') } catch (error) { if (isAbsent(error)) return false; throw error }
  return text.split('\n').some(raw => {
    try { const r = JSON.parse(raw); return r?.pr === pr && r.head === head && r.mergeSha === mergeSha } catch { return false }
  })
}

async function verify(top, dir, args) {
  const merged = readState(dir, FILES.merged)
  if (merged === null) throw refuse('NOT_MERGED', 2)
  const extra = { mergeSha: merged.mergeSha, targets: merged.targets }
  if (args.verifyRound !== undefined) extra.verifyRound = args.verifyRound
  if (args.prior !== undefined) extra.prior = args.prior
  return runStage('verify', top, dir, args, extra, null)
}

// ---------------------------------------------------------------- CLI

// Returns { exit, stdout, stderr }. A throw that is not a Refusal is IO_ERROR, exit 3.
async function run(argv) {
  try {
    const { verb, args } = parseInput(argv)
    const { top, dir } = locate(args.repo, args.pr)
    ensureDir(dir)
    let report
    if (verb === 'approve') report = approve(top, dir, args)
    else if (verb === 'policy-merge') report = policyMerge(top, dir, args)
    else {
      const result = verb === 'land' ? await land(top, dir, args)
        : verb === 'verify' ? await verify(top, dir, args) : await readStage(verb, top, dir, args)
      writeState(dir, FILES.ledger, result.ledger)
      report = { status: result.ledger.status, file: FILES.ledger, stateDir: dir, invocationId: result.invocationId }
    }
    return { exit: 0, stdout: `${JSON.stringify(report)}\n`, stderr: '' }
  } catch (error) {
    const failure = error instanceof Refusal ? error : refuse('IO_ERROR', 3)
    return { exit: failure.exit, stdout: '', stderr: `${JSON.stringify({ error: failure.code })}\n` }
  }
}

function isMainModule() {
  try {
    return typeof process.argv[1] === 'string' && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch { return false }
}

// process.exitCode, never process.exit(): stdout to a pipe may still be flushing.
if (isMainModule()) {
  const { exit, stdout, stderr } = await run(process.argv.slice(2))
  if (stdout) process.stdout.write(stdout)
  if (stderr) process.stderr.write(stderr)
  process.exitCode = exit
}
