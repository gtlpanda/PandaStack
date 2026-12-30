// Plan a paired hunt replay from finished hunts: options, step limit, and every recorded decline. Reads only.
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { ledgerProblems, readRegularFile, DECLINED_NOTE, PROVIDERS } from '../../core/skills/findings/findings.mjs'
import { earlierDeclines } from '../../graphs/hunt/skills/bughunt/earlier-declines.mjs'
import { safeGit } from '../../graphs/hunt/skills/bughunt/git-env.mjs'
import { nativeCommonDirectory } from '../../graphs/hunt/skills/bughunt/native-status.mjs'

export const SIDES = ['old', 'new']
const SETTINGS = ['provider', 'model', 'effort']
const PATHS = ['old', 'new', 'items', 'out']
const OPTIONS = [...PATHS, ...SETTINGS, ...SIDES.flatMap(side => SETTINGS.map(key => `${side}-${key}`)), 'target', 'max-steps']
const DEFAULT_MAX_STEPS = 40
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/
// The latest ledger of a hunt (or one set aside, or a fill's), or the saved result of one of its earlier runs.
const HUNT = /^([a-z0-9][a-z0-9._-]*)\/(?:(?:fills\/[a-zA-Z0-9_-]+\/)?ledger(?:-[a-zA-Z0-9._-]+)?|(native\/[a-zA-Z0-9_-]+\/result))\.json$/
const REACHED_REPRODUCTION = ['confirmed', 'reproduced', 'preexisting', 'not_reproduced']
const HELD = new Map([['declined', 'declined replay in history'], ['pending', 'unconfirmed replay in history'],
  ['unwritten', 'replay without a test in history']])
const digest = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')

export function replayArgs(args) {
  if (!Array.isArray(args)) throw new Error('Expected replay options')
  const given = {}
  for (let i = 0; i < args.length; i++) {
    const option = args[i]
    if (typeof option !== 'string' || !option.startsWith('--')) throw new Error('Expected replay options')
    const key = option.slice(2)
    if (Object.hasOwn(given, key)) throw new Error(`duplicate ${option}`)
    if (key === 'run') { given.run = true; continue }
    if (!OPTIONS.includes(key)) throw new Error(`unknown option ${option}`)
    const value = args[++i]
    if (typeof value !== 'string' || !value.trim() || value.startsWith('--')) throw new Error(`${option} needs a value`)
    given[key] = value
  }
  const missing = PATHS.filter(key => !given[key])
  if (missing.length) throw new Error(`Missing required options: ${missing.map(key => `--${key}`).join(', ')}`)
  if (given.target && given.target !== 'tokens' && !/^opened:[\w.-][\w./-]*$/.test(given.target)) {
    throw new Error(`${given.target} is not a supported target (use tokens or opened:<path suffix>)`)
  }
  const maxSteps = Number(given['max-steps'] ?? DEFAULT_MAX_STEPS)
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1) throw new Error('--max-steps must be a positive integer')
  return { ...Object.fromEntries(PATHS.map(key => [key, given[key]])), run: given.run ?? false,
    target: given.target ?? null, maxSteps, arms: armSettings(given) }
}

// Each version has its own provider, model and effort. Only the version may differ, so unequal settings are refused.
function armSettings(given) {
  const arms = Object.fromEntries(SIDES.map(side => [side,
    Object.fromEntries(SETTINGS.map(key => [key, given[`${side}-${key}`] ?? given[key]]))]))
  for (const key of SETTINGS) {
    for (const side of SIDES) {
      if (!NAME.test(arms[side][key] ?? '')) throw new Error(`The ${side} version needs a valid --${key} (or --${side}-${key})`)
    }
    if (arms.old[key] !== arms.new[key]) {
      throw new Error(`Both versions must use the same ${key}: old has ${arms.old[key]}, new has ${arms.new[key]}`)
    }
  }
  return arms
}

export function gitRead(repo, args) {
  const result = safeGit(repo, args)
  if (!result.ok) throw new Error(`Git ${args[0]} failed: ${result.error}`)
  return result.stdout.trim()
}

export function outsideSources(path, sources) {
  path = resolve(path)
  const missing = []
  while (!existsSync(path)) {
    missing.unshift(path.split(sep).at(-1))
    path = dirname(path)
  }
  const destination = join(realpathSync.native(path), ...missing) // native: the name as the disk spells it, on macOS too
  if (sources.some(source => destination === source || destination.startsWith(source + sep))) {
    throw new Error('Replay output and state must be outside the source repositories')
  }
  return destination
}

// Holds live here, whatever --out is, so a new output folder never forgets a decline.
export function replayStateDir(env = process.env) {
  if (env.PANDASTACK_HUNT_REPLAY_STATE) return resolve(env.PANDASTACK_HUNT_REPLAY_STATE)
  const base = isAbsolute(env.XDG_STATE_HOME ?? '') ? env.XDG_STATE_HOME : join(homedir(), '.local', 'state')
  return join(base, 'pandastack', 'hunt-replay')
}

function source(repo) {
  const root = realpathSync.native(gitRead(resolve(repo), ['rev-parse', '--show-toplevel']))
  // Every checkout of the repository, so output cannot land in another one.
  const checkouts = gitRead(root, ['worktree', 'list', '--porcelain']).split('\n')
    .filter(line => line.startsWith('worktree ')).map(line => line.slice('worktree '.length))
  return { root, common: nativeCommonDirectory(root), checkouts, revision: gitRead(root, ['rev-parse', '--verify', 'HEAD^{commit}']) }
}

function version(repo) {
  const found = source(repo)
  return { ...found, dirty: gitRead(found.root, ['--no-optional-locks', 'status', '--porcelain']) !== '' }
}

function contains(root, ancestor, tip) {
  const { status } = safeGit(root, ['merge-base', '--is-ancestor', ancestor, tip])
  if (![0, 1].includes(status)) throw new Error('unknown decline ancestry')
  return status === 0
}

// Whether the commit `head` is part of what `target` changes.
const changes = (root, target, head) => contains(root, head, target.head) && !contains(root, head, target.mergeBase)

// Every commit hunted under this hunt's name, from its ledgers: the latest, those set aside, and its fills'. A branch
// hunted by itself and as a pull request has two names, and no record links them.
function huntedHeads(common, key) {
  const own = join(common, 'bughunt', key), fills = join(own, 'fills')
  const folders = [own, ...(existsSync(fills) ? readdirSync(fills).map(name => join(fills, name)) : [])]
  return folders.flatMap(folder => readdirSync(folder).filter(name => /^ledger(?:-.+)?\.json$/.test(name))
    .flatMap(name => JSON.parse(readRegularFile(join(folder, name))).runs.map(({ head }) => head)))
}

// Why a past hunt may not be sent again, or null. A hunt itself asks only about its own commit and provider. A replay
// asks about both providers, every commit of the change, and every commit hunted under the same name. A record
// that cannot be read holds the item, and so does a cut history, where Git leaves out commits without saying so.
export function declinedHistory({ root, common }, key, { mergeBase, head }) {
  try {
    if (gitRead(root, ['rev-parse', '--is-shallow-repository']) !== 'false' || existsSync(join(common, 'info', 'grafts'))) {
      return 'uncertain refusal history'
    }
    const heads = new Set([...gitRead(root, ['rev-list', `${mergeBase}..${head}`]).split('\n'), ...huntedHeads(common, key)])
    const found = [...heads].flatMap(commit => PROVIDERS.map(provider => earlierDeclines(common, commit, provider)))
    if (found.some(({ unreadable }) => unreadable.length)) return 'uncertain refusal history'
    const declined = ({ lenses, reproductions, stops, repairs }) => [lenses, reproductions, stops, repairs].some(steps => steps.length)
    return found.some(declined) ? 'recorded decline in hunt history' : null
  } catch { return 'uncertain refusal history' }
}

// Every hold: {branchKey, head, status, file}. What a damaged one no longer says is taken from its name. A file with
// neither a branch nor a commit holds nothing, and the plan names it.
export function replayHolds(state) {
  let files
  try { files = readdirSync(join(state, 'holds')) }
  catch (error) { if (error.code === 'ENOENT') return []; throw error }
  return files.filter(name => name.endsWith('.json')).map(name => {
    const file = join(state, 'holds', name)
    let row = null
    try { row = JSON.parse(readRegularFile(file)) } catch { /* known by its name */ }
    const [, branchKey, head] = /^(.+)-([a-f0-9]{40}|[a-f0-9]{64})\.json$/.exec(name) ?? []
    return { branchKey: typeof row?.branchKey === 'string' ? row.branchKey : branchKey, head: SHA.test(row?.head) ? row.head : head,
      status: row?.status, file }
  })
}

export function replayHold(item, holds) {
  const { repo: { root }, target } = item
  // A commit this repository does not have (status 1), or whose name has another length, belongs to another one.
  const stacked = head => head.length === target.head.length && safeGit(root, ['cat-file', '-e', head]).status !== 1 &&
    changes(root, target, head)
  for (const { branchKey, head, status, file } of holds) {
    try { if (branchKey !== item.branchKey && !(head && stacked(head))) continue }
    catch { return `Git cannot tell whether ${file} holds this commit` }
    return HELD.get(status) ?? `held by ${file}, which cannot be read`
  }
  return null
}

function readJson(path) {
  try { return JSON.parse(readRegularFile(path)) } catch (error) { throw new Error(`Cannot read ${path}: ${error.message}`) }
}

// The hunt a row names: {ledger, saved, target}. An earlier run has its own findings and commits, but not the target's name.
function savedHunt(repo, hunt) {
  const [, key, earlierRun] = HUNT.exec(hunt)
  const root = join(repo.common, 'bughunt')
  const ledger = readJson(earlierRun ? join(root, key, 'ledger.json') : join(root, hunt))
  const saved = earlierRun ? readJson(join(root, hunt)) : ledger
  const { head, mergeBase } = (earlierRun ? saved : ledger.target) ?? {}
  if (!ledger.target || !SHA.test(head) || !SHA.test(mergeBase)) throw new Error(`${hunt} has no valid commits`)
  const last = earlierRun ? saved : ledger.runs?.at?.(-1)
  const finished = saved.status === 'done' && last?.status === 'done' && last.head === head
  return { key, ledger, saved, target: { ...ledger.target, head, mergeBase }, finished }
}

function planItem(row, number, repoOf) {
  if (typeof row?.repo !== 'string' || !row.repo || typeof row.hunt !== 'string' || !HUNT.test(row.hunt) ||
      typeof row.finding !== 'string' || !/^F[1-9][0-9]*$/.test(row.finding)) {
    throw new Error(`Replay items: item ${number} needs a repo, a saved hunt and a finding ID`)
  }
  const repo = repoOf(row.repo)
  const { key, ledger, saved, target, finished } = savedHunt(repo, row.hunt)
  // declinedBy, or the note an older version left.
  const declined = [ledger, saved].some(({ findings }) => findings?.some?.(finding =>
    finding?.reproduction_artifact?.declinedBy || finding?.reproduction_artifact?.reason === DECLINED_NOTE))
  const skip = declinedHistory(repo, key, target) ?? (declined ? 'recorded decline on a finding' : null)
  const finding = saved.findings?.find?.(candidate => candidate?.finding_id === row.finding)
  if (!skip && (ledgerProblems(ledger).length || !finished || !finding || finding.head !== target.head || finding.stale ||
      !REACHED_REPRODUCTION.includes(finding.verification_status))) {
    throw new Error(`Replay items: item ${number} must name a confirmed finding of a finished hunt, at the commit it hunted`)
  }
  // A hunt and its fill both number findings from F1, so the title tells two apart.
  return { id: digest(target.head, row.finding, finding?.title), key, branchKey: digest(repo.common, key), repo, target, finding,
    hunt: row.hunt, findingId: row.finding, skip }
}

export function planReplay(options, rows, stateDir) {
  if (!Array.isArray(rows) || !rows.length) throw new Error('Replay items must be a nonempty array')
  const versions = { old: version(options.old), new: version(options.new) }
  const repos = new Map()
  const repoOf = path => {
    if (!repos.has(path)) repos.set(path, source(path))
    return repos.get(path)
  }
  const items = rows.map((row, index) => planItem(row, index + 1, repoOf))
  if (new Set(items.map(({ id }) => id)).size !== items.length) throw new Error('duplicate finding in replay items')
  const sources = [...Object.values(versions), ...repos.values()].flatMap(({ root, common, checkouts }) => [root, common, ...checkouts])
  const state = outsideSources(stateDir, sources)
  const holds = replayHolds(state)
  for (const item of items) item.skip ??= replayHold(item, holds)
  const steps = 2 * items.filter(item => !item.skip).length
  if (steps > options.maxSteps) throw new Error(`${steps} model steps exceeds the limit of ${options.maxSteps}`)
  return { items, steps, versions, strayHolds: holds.filter(({ branchKey, head }) => !branchKey && !head).map(({ file }) => file), out: outsideSources(options.out, sources), state, sources, options }
}
