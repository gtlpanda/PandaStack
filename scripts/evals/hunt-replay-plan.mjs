// Plan paired hunt replay from local, read-only hunt records.
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { ledgerProblems, readRegularFile, DECLINED_NOTE } from '../../core/skills/findings/findings.mjs'
import { safeGit } from '../../graphs/hunt/skills/bughunt/git-env.mjs'
import { refusalCommon, refusalInventory } from '../../graphs/hunt/skills/bughunt/refusal-resolution.mjs'
import { recordedDeclines, scopedRefusals } from '../../graphs/hunt/skills/bughunt/review-status.mjs'

const REQUIRED = ['old', 'new', 'items', 'provider', 'model', 'effort', 'out']
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const name = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/
const huntPath = /^[a-z0-9][a-z0-9._-]*(?:\/fills\/[a-zA-Z0-9_-]+)?\/ledger(?:-[a-zA-Z0-9._-]+)?\.json$/
const within = (path, directory) => path === directory || path.startsWith(directory + sep)
const digest = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')

export function replayArgs(args) {
  if (!Array.isArray(args)) throw new Error('Expected replay options')
  const result = {}
  for (let i = 0; i < args.length; i++) {
    const option = args[i]
    if (typeof option !== 'string' || !option.startsWith('--')) throw new Error('Expected replay options')
    const key = option.slice(2)
    if (Object.hasOwn(result, key)) throw new Error(`duplicate ${option}`)
    if (key === 'run') { result.run = true; continue }
    if (![...REQUIRED, 'target', 'max-steps'].includes(key)) throw new Error(`unknown option ${option}`)
    const value = args[++i]
    if (typeof value !== 'string' || !value.trim() || value.startsWith('--')) throw new Error(`${option} needs a value`)
    result[key] = value
  }
  if (REQUIRED.some(key => !Object.hasOwn(result, key))) throw new Error('Missing required replay options')
  if (result.provider !== 'codex') throw new Error('Only the Codex hunt runner can be replayed in this slice')
  if (!name.test(result.model) || !name.test(result.effort)) throw new Error('Invalid model or effort')
  if (result.target && result.target !== 'tokens' && !/^opened:[\w./-]+$/.test(result.target)) {
    throw new Error(`${result.target} is not a supported target (use tokens or opened:<path suffix>)`)
  }
  const maxSteps = Number(result['max-steps'] ?? 40)
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1) throw new Error('--max-steps must be a positive integer')
  return { ...result, run: result.run ?? false, target: result.target ?? null, maxSteps }
}

export function gitRead(repo, args) {
  const result = safeGit(repo, args)
  if (!result.ok) throw new Error(`Git ${args[0]} failed: ${result.error}`)
  return result.stdout.trim()
}

export function outsideSources(path, sources) {
  path = resolve(path)
  const existing = []
  while (!existsSync(path)) {
    existing.unshift(path.split(sep).at(-1))
    path = dirname(path)
  }
  const destination = join(realpathSync(path), ...existing)
  if (sources.some(source => within(destination, source))) throw new Error('Replay output and state must be outside source repositories')
  return destination
}

function source(repo) {
  const root = realpathSync(gitRead(resolve(repo), ['rev-parse', '--show-toplevel']))
  return { root, common: refusalCommon(root), revision: gitRead(root, ['rev-parse', '--verify', 'HEAD^{commit}']) }
}

function historySkip({ root, common }, file, target) {
  try {
    const history = recordedDeclines(common)
    if (history.some(decline => decline.problem)) return 'uncertain refusal history'
    const key = file.split('/')[0]
    const branchHistory = ({ head, pr, file: recorded }) => {
      if (recorded.startsWith(`bughunt/${key}/`) || head === target.head || (pr && Number(target.pr) === pr)) return true
      const contains = (ancestor, tip) => {
        const check = safeGit(root, ['merge-base', '--is-ancestor', ancestor, tip])
        if (![0, 1].includes(check.status)) throw new Error('unknown decline ancestry')
        return check.ok
      }
      return contains(head, target.head) && !contains(head, target.mergeBase)
    }
    if (history.some(branchHistory) || scopedRefusals(root, refusalInventory(common), () => target).length) {
      return 'recorded decline in hunt history'
    }
  } catch { return 'uncertain refusal history' }
  return null
}

export function replayHolds(state) {
  if (!state) return []
  const directory = join(state, 'holds')
  let files
  try { files = readdirSync(directory) }
  catch (error) { if (error.code === 'ENOENT') return []; throw error }
  return files.filter(file => file.endsWith('.json')).map(file => {
    const row = JSON.parse(readRegularFile(join(directory, file)))
    if (typeof row?.headKey !== 'string' || typeof row.branchKey !== 'string' ||
        !['pending', 'declined'].includes(row.status)) throw new Error('Invalid replay refusal history')
    return row
  })
}

export function replayHold(item, holds) {
  const row = holds.find(row => row.headKey === item.headKey || row.branchKey === item.branchKey)
  return row ? (row.status === 'declined' ? 'declined replay in history' : 'unconfirmed replay in history') : null
}

export function planReplay(options, rows, state) {
  if (!Array.isArray(rows) || !rows.length) throw new Error('Replay items must be a nonempty array')
  const versions = { old: source(options.old), new: source(options.new) }
  const repos = new Map()
  const identities = new Set()
  const items = rows.map((row, index) => {
    if (!row || typeof row.repo !== 'string' || !row.repo || typeof row.hunt !== 'string' || !huntPath.test(row.hunt) ||
        typeof row.finding !== 'string' || !/^F[1-9][0-9]*$/.test(row.finding)) throw new Error('Invalid replay items or finding ID')
    if (!repos.has(row.repo)) repos.set(row.repo, source(row.repo))
    const repo = repos.get(row.repo)
    const file = join(repo.common, 'bughunt', row.hunt)
    if (realpathSync(file) !== file) throw new Error('Hunt ledger must be at its recorded path')
    const ledger = JSON.parse(readRegularFile(file))
    const target = ledger?.target, run = ledger?.runs?.at?.(-1)
    if (!target || !SHA.test(target.head) || !SHA.test(target.mergeBase)) throw new Error('Invalid hunt revisions')
    const held = historySkip(repo, row.hunt, target)
    const finding = ledger.findings?.find?.(candidate => candidate.finding_id === row.finding)
    const skip = held ?? (ledger.findings?.some?.(f => f.reproduction_artifact?.reason === DECLINED_NOTE)
      ? 'recorded decline on a finding' : null)
    if (!skip && (ledgerProblems(ledger).length || !finding || finding.head !== target.head || finding.stale ||
        run?.head !== target.head || run.status !== 'done' || ledger.status !== 'done')) {
      throw new Error(`Item ${index + 1} must name a finding from a finished hunt at its saved head`)
    }
    const branchKey = digest(repo.common, row.hunt.split('/')[0])
    const headKey = digest(target.head)
    const id = digest(headKey, row.finding)
    if (identities.has(id)) throw new Error('duplicate finding in replay items')
    identities.add(id)
    return { id, branchKey, headKey, repo, target, finding, hunt: row.hunt, findingId: row.finding, skip }
  })
  const sources = [...Object.values(versions), ...repos.values()].flatMap(repo => [repo.root, repo.common])
  state = state && outsideSources(state, sources)
  const holds = replayHolds(state)
  for (const item of items) item.skip ??= replayHold(item, holds)
  const steps = 2 * items.filter(item => !item.skip).length
  if (steps > options.maxSteps) throw new Error(`${steps} model steps exceeds the limit of ${options.maxSteps}`)
  return { items, steps, versions, out: outsideSources(options.out, sources), state, options }
}
