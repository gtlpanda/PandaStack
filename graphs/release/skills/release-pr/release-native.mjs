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
// approval with no leaf and on either runtime: it acts only on the tuple the approval was made for,
// judges the PR again, runs one fixed `gh pr merge` on its url, and the run that merged appends the
// authoritative record <git-common-dir>/pandastack/policy-merges.jsonl. The session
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
import { writeOnce } from '../../../hunt/skills/bughunt/opened-record.mjs'
import { evaluate } from './merge-policy.mjs'
import { appendRecord, CLAIMED_BY, mergeBody, mergeClaimFile, MERGED_BY, pandastackDir, pandastackIn } from './merge-record.mjs' // the authoritative record of the merges this code made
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

// The merge marker, created complete and exclusively (writeOnce, flushed to disk) immediately before the merger is
// dispatched and never removed: the merge is attempted at most once per pull request. Returns false when a marker
// already exists or cannot be written, which refuses the dispatch.
function claimMergeAttempt(dir, record) {
  try { return writeOnce(join(dir, FILES.attempt), `${JSON.stringify(record)}\n`) === 'created' } catch { return false }
}

// The head's one merge claim for land, taken before its own marker (S2a hunt r4 F7): held by auto-merge or a
// policy-merge, no merger runs. git is asked only with rev-parse (cp-08). False when held or not writable.
function claimLandMerge(top, attempt) {
  try {
    const common = gitOut(top, 'rev-parse', '--path-format=absolute', '--git-common-dir')
    return writeOnce(mergeClaimFile(pandastackIn(common), attempt.pr, attempt.head), `${JSON.stringify({ ...attempt, by: CLAIMED_BY.land })}\n`) === 'created'
  } catch { return false }
}

// Wraps the Codex provider so the merger leaf is dispatched only if it wins the head's merge claim and the marker.
// A refused dispatch is a failed leaf the graph turns into an escalation; nothing is spawned.
function mergeGuardedProvider(inner, top, dir, attempt) {
  return Object.freeze({
    async runLeaf(request) {
      if (request?.agentType === MERGER_ROLE && !(claimLandMerge(top, attempt) && claimMergeAttempt(dir, attempt))) {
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
  const provider = attempt === null ? inner : mergeGuardedProvider(inner, top, dir, attempt)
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

const sha256 = text => createHash('sha256').update(text).digest('hex')

// The ready ledger and the sha256 of its JSON (the ready reading a policy approval is bound to), or null.
function readyReading(dir) {
  const ledger = readState(dir, FILES.ledger)
  return ledger === null ? null : { ledger, sha: sha256(JSON.stringify(ledger)) }
}

// The merge policy's verdict for PR pr at exactly head into base, read from GitHub and git now. Returns
// { method, url, factsSha256, checkedAt } when eligible (url: the PR's, matched to this checkout's origin), else throws the refusal: POLICY_UNREADABLE (exit 3) when a fact
// cannot be read, HEAD_MISMATCH or NOT_ELIGIBLE (exit 2). Why it is not eligible is never printed here:
// `merge-facts.mjs check` shows it.
function judge(top, gh, { pr, head, base }) {
  let facts, policyResult, prUrl
  try { ({ facts, policyResult, prUrl } = collectFacts({ repo: top, pr, gh })) } catch (e) { throw e?.code === 'PR_CHANGED' ? refuse('BINDING_CHANGED', 2) : refuse('POLICY_UNREADABLE', 3) }
  if (facts.pr.headRefOid !== head || facts.pr.baseRefName !== base) throw refuse('HEAD_MISMATCH', 2)
  const verdict = evaluate(facts, policyResult)
  if (!verdict.eligible) throw refuse('NOT_ELIGIBLE', 2)
  return { method: verdict.method, url: prUrl, factsSha256: sha256(JSON.stringify(facts)), checkedAt: new Date().toISOString(), facts, openFindings: verdict.openFindings }
}

// The approval held now, or null when the file holds none that can be read (a policy approve then replaces it).
function heldApproval(dir) {
  try { return readState(dir, FILES.approval) } catch { return null }
}

// A person's approval of exactly this pr, head and base.
const isPersonApproval = (held, { pr, head, base }) => held !== null && held.by === undefined && held.pr === pr && held.head === head && held.base === base

// Saves the approval for one exact head. Only for the head and base the last `ready` stage reported.
// A person's approval is { pr, head, base }; the policy's adds by: 'policy' and is saved only when eligible.
// A policy approve first removes any approval held (P7b2 hunt F1): /release-pr asks the policy before the person
// (step 4), so a held approval is from an earlier reading, and Claude's session keeps its approval file across
// readings. Refused, it leaves none, so the person is asked again and `land` finds nothing to merge.
function approve(top, dir, args) {
  const ledger = readState(dir, FILES.ledger)
  if (ledger === null || ledger.stage !== 'ready' || ledger.status !== 'ready-to-merge' || ledger.pr !== args.pr) {
    throw refuse('NOT_READY', 2)
  }
  if (ledger.head !== args.head || ledger.base !== args.base) throw refuse('HEAD_MISMATCH', 2)
  if (readState(dir, FILES.attempt) !== null) throw refuse('MERGE_ALREADY_ATTEMPTED', 2)
  if (args.policy === true) {
    removeState(dir, FILES.approval)
    const { url } = judge(top, defaultGh(top), args)
    // Judging takes seconds of gh calls: a person approval saved meanwhile is newer, and is kept. (No lock: one saved
    // in the last instant before the rename still loses.)
    if (isPersonApproval(heldApproval(dir), args)) return { approved: true, head: args.head, by: 'person', kept: true }
    writeState(dir, FILES.approval, { pr: args.pr, head: args.head, base: args.base, by: 'policy', url, readySha: sha256(JSON.stringify(ledger)) })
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
// What a policy approval is bound to (rule 1): the PR's url, number, head, base and the ready reading.
const BOUND = ['url', 'pr', 'head', 'base', 'readySha']
const PR_URL = /^https:\/\/[A-Za-z0-9.-]+\/[\w.-]+\/[\w.-]+\/pull\/([1-9]\d*)$/
const isPrUrl = (url, pr) => typeof url === 'string' && PR_URL.exec(url)?.[1] === String(pr)

// The policy approval and the ready reading it is bound to, as they are now. Refuses NO_APPROVAL, NOT_POLICY_APPROVAL,
// NOT_READY, or BINDING_CHANGED when the approval was made for another tuple than this reading (rule 1).
function boundApproval(dir, pr) {
  const approval = readState(dir, FILES.approval)
  if (approval === null || approval.pr !== pr) throw refuse('NO_APPROVAL', 2)
  if (approval.by !== 'policy') throw refuse('NOT_POLICY_APPROVAL', 2)
  const ready = readyReading(dir)
  if (ready === null || ready.ledger.stage !== 'ready' || ready.ledger.status !== 'ready-to-merge' || ready.ledger.pr !== pr) {
    throw refuse('NOT_READY', 2)
  }
  if (!isPrUrl(approval.url, pr) || approval.readySha !== ready.sha || approval.head !== ready.ledger.head ||
    approval.base !== ready.ledger.base) throw refuse('BINDING_CHANGED', 2)
  return { approval, ready: ready.ledger }
}

// gh's JSON for the PR named by its url (never a bare number gh could resolve in another repository), or null.
function readPr(gh, url, fields) {
  const view = gh(['pr', 'view', url, '--json', fields])
  try {
    const pr = view.ok ? JSON.parse(view.stdout) : null
    return pr !== null && typeof pr === 'object' && !Array.isArray(pr) ? pr : null
  } catch { return null }
}

// The policy's merge (merge-policy P7b, P7b1c). Rule 1: it acts only on the tuple the approval was made for. The
// approval and the ready reading are read, the policy judges the PR twice, from GitHub and this clone each time (the
// second run is the check: nothing the decision reads can be missing from it, S2a hunt r9 F1), and the approval and
// ready reading are read again; any difference refuses, and a refusal deletes nothing (land refuses a policy approval,
// and this verb always judges again). Then the head's merge claim and the marker are claimed and gh merges that url at
// that head. GitHub cannot pin the base of a merge: a retarget after the second run is caught only by the read-back.
function policyMerge(top, dir, args) {
  const gh = defaultGh(top)
  const attempted = readState(dir, FILES.attempt)
  if (attempted !== null) return rerun(top, dir, gh, attempted, args.pr)
  const { approval, ready } = boundApproval(dir, args.pr)
  const verdict = judge(top, gh, approval)
  if (verdict.url !== approval.url) throw refuse('BINDING_CHANGED', 2)
  // The decision run again: another verdict, method, url or base tip is BINDING_CHANGED, and the next policy-merge judges
  // again (S2a hunt r2 F1, r4 F1, F9, r5 F3, r9 F1). A fact it cannot read is POLICY_UNREADABLE.
  let second
  try { second = judge(top, gh, approval) } catch (e) { throw e instanceof Refusal && e.code === 'POLICY_UNREADABLE' ? e : refuse('BINDING_CHANGED', 2) }
  if (second.url !== verdict.url || second.method !== verdict.method || second.facts.pr.baseRefOid !== verdict.facts.pr.baseRefOid) throw refuse('BINDING_CHANGED', 2)
  // The approval and the ready reading, read again after the last GitHub read: a ready run or approval written while
  // GitHub was read supersedes this one (S2a hunt r5 F10). Nothing but the claim comes after this.
  const again = boundApproval(dir, args.pr).approval
  if (BOUND.some(k => again[k] !== approval[k])) throw refuse('BINDING_CHANGED', 2)
  const attempt = { url: approval.url, pr: args.pr, head: approval.head, base: approval.base, readySha: approval.readySha, by: 'policy',
    method: verdict.method, factsSha256: verdict.factsSha256, checkedAt: verdict.checkedAt, openFindings: verdict.openFindings, at: new Date().toISOString(),
    targets: Array.isArray(ready.targets) ? ready.targets : [] }
  // The head's one merge claim (merge-record.mjs), claimed first: whichever path holds it (auto-merge, land, this)
  // sends the merge, and no other path sends a second request for this head (S2a hunt r3 F3, r4 F7).
  let shared
  try {
    shared = writeOnce(mergeClaimFile(pandastackDir(top), args.pr, attempt.head),
      `${JSON.stringify({ url: attempt.url, pr: attempt.pr, head: attempt.head, base: attempt.base, at: attempt.at, method: attempt.method, by: CLAIMED_BY.policy })}\n`)
  } catch { throw refuse('IO_ERROR', 3) }
  if (shared !== 'created' || !claimMergeAttempt(dir, attempt)) throw refuse('MERGE_ALREADY_ATTEMPTED', 2)
  const merge = gh(['pr', 'merge', attempt.url, '--match-head-commit', attempt.head, `--${attempt.method}`, '--body', mergeBody(attempt.head, MERGED_BY.policy)])
  // gh exits 0 without merging when its own reading finds the PR already merged, with only this warning (gh 2.89.0
  // pkg/cmd/pr/merge/merge.go): then the merge is someone else's.
  return settle(top, dir, gh, attempt, merge.ok && !/was already merged/.test(merge.error))
}

// After a policy attempt: never a second merge, and never a record (rule 2). A merge already confirmed (merge.json) is
// returned without asking GitHub again, its land ledger rebuilt if it was never written; otherwise the PR is read back
// by its url. A person's attempt refuses.
function rerun(top, dir, gh, attempted, pr) {
  if (attempted.by !== 'policy' || attempted.pr !== pr || typeof attempted.head !== 'string' || !FULL_OID.test(attempted.head) ||
    !isPrUrl(attempted.url, pr)) throw refuse('MERGE_ALREADY_ATTEMPTED', 2)
  const merged = readState(dir, FILES.merged)
  if (typeof merged?.mergeSha !== 'string' || !FULL_OID.test(merged.mergeSha)) return settle(top, dir, gh, attempted, false)
  // settle writes merge.json before the land ledger. If that write failed, the ledger is still the ready reading:
  // rebuild the land ledger from merge.json. A later stage's ledger (verify) is never overwritten.
  const ledger = readState(dir, FILES.ledger)
  if (ledger === null || ledger.stage === 'ready') {
    const rebuilt = landLedger(attempted, Array.isArray(merged.targets) ? merged.targets : [])
    markMerged(rebuilt, merged.mergeSha, false, 'merged; ledger rebuilt from merge.json by a rerun')
    rebuilt.warnings.push('rebuilt by a rerun: whether this merge was recorded is in pandastack/policy-merges.jsonl')
    writeState(dir, FILES.ledger, rebuilt)
  }
  return { status: 'merged', file: FILES.ledger, stateDir: dir, recorded: false }
}

// The land ledger of a policy attempt, before its outcome is known. settle and a rerun build it the same way.
function landLedger(attempt, targets) {
  return { stage: 'land', status: 'escalate', reason: '', pr: attempt.pr, head: attempt.head, base: attempt.base, merge: null, targets, warnings: [] }
}

// Marks a land ledger as merged at mergeSha.
function markMerged(ledger, mergeSha, byThisAttempt, detail) {
  Object.assign(ledger, { status: 'merged', reason: `merged as ${mergeSha}`,
    merge: { outcome: 'MERGED', merge_sha: mergeSha, by_this_attempt: byThisAttempt, detail } })
}

// Reads the PR back by its url and saves the outcome. MERGED at the attempted url, head and base is `merged`
// (merge.json for verify). Rule 2: it is recorded only when own, i.e. in the run that claimed the marker, when gh
// exited 0 and did not find the PR already merged. A merge on another base escalates naming that base. Anything else
// is `escalate`. A state write that fails here exits 3 (IO_ERROR); a rerun then reads the PR back, never recording.
function settle(top, dir, gh, attempt, own) {
  const pr = readPr(gh, attempt.url, 'state,url,mergeCommit,mergedAt,headRefOid,baseRefName')
  const mergeSha = pr?.mergeCommit?.oid
  const targets = Array.isArray(attempt.targets) ? attempt.targets : []
  const ledger = landLedger(attempt, targets)
  let recorded = false
  const ours = pr?.state === 'MERGED' && pr.url === attempt.url && pr.headRefOid === attempt.head
  if (ours && pr.baseRefName === attempt.base && typeof mergeSha === 'string' && FULL_OID.test(mergeSha)) {
    markMerged(ledger, mergeSha, own, own ? 'merged by the merge policy' : 'merged, but not confirmed as this policy merge')
    // The record first: a state write that fails after it leaves the record kept and a rerun that never writes one.
    if (own) {
      recorded = appendRecord(top, { v: 1, url: attempt.url, pr: attempt.pr, base: attempt.base, head: attempt.head, readySha: attempt.readySha,
        mergeSha, method: attempt.method, checkedAt: attempt.checkedAt, mergedAt: typeof pr.mergedAt === 'string' ? pr.mergedAt : null,
        factsSha256: attempt.factsSha256, openFindings: Array.isArray(attempt.openFindings) ? attempt.openFindings : null })
    }
    if (!recorded) ledger.warnings.push(own ? 'the merge record could not be appended to pandastack/policy-merges.jsonl: this merge is not counted'
      : 'not recorded: gh failed or found the pull request already merged, or this is a rerun, so this merge is not counted as the policy\'s')
    writeState(dir, FILES.merged, { mergeSha, targets })
  } else if (ours && typeof pr.baseRefName === 'string' && pr.baseRefName !== attempt.base) {
    ledger.reason = `the merge landed on ${pr.baseRefName}, not ${attempt.base}, the approved base: a person must act on ${pr.baseRefName} now ` +
      '(the pull request was retargeted after the last check; nothing is recorded and verify does not run)'
  } else {
    const what = pr === null ? 'the pull request could not be read back'
      : pr.url !== attempt.url ? 'gh read back another pull request'
        : pr.state !== 'MERGED' ? (own ? `gh reported a merge, but the pull request is ${pr.state}` : 'gh pr merge did not merge')
          : pr.headRefOid !== attempt.head ? 'the pull request merged at another head' : 'GitHub gave no merge commit'
    ledger.reason = `${what}; ${UNKNOWN_MERGE}`
  }
  writeState(dir, FILES.ledger, ledger)
  return { status: ledger.status, file: FILES.ledger, stateDir: dir, recorded }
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
