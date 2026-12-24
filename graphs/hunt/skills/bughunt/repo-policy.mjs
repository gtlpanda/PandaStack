// repo-policy.mjs - a repo's merge policy: .pandastack/merge-policy.json at the base ref,
// plus built-in guarded and protected paths, autobuild.json frozen paths and hash-pinned
// files. Every invalid or unreadable input fails closed as { ok: false, error }.
import { commitOf } from './review-status.mjs'
import { git as rawGit } from '../../../build/skills/build-app/driver/proc.mjs'

// The repo's own hooks and fsmonitor never run for these reads; pathspecs are literal.
const SAFE_GIT = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false']
const git = (repo, args) => rawGit(repo, [...SAFE_GIT, '--literal-pathspecs', ...args], { timeoutMs: 15_000 })
const POLICY_FILE = '.pandastack/merge-policy.json'
const GUARDED = ['.github/', '.pandastack/', 'CODEOWNERS', '.claude/', '.codex/', '.githooks/', '.husky/']
const PROTECTED = ['CLAUDE.md', 'AGENTS.md', 'autobuild.json']
const KEYS = ['version', 'autoMerge', 'productionBranches', 'requiredChecks', 'protected', 'guarded', 'hashPins', 'mergeMethod', 'carryOver']
const isObject = x => x !== null && typeof x === 'object' && !Array.isArray(x)
const isText = x => typeof x === 'string' && x.length > 0
// Repo-relative and literal, so it can match a path git lists: no leading '/', no empty, '.'
// or '..' segment (a trailing '/' is allowed), no '*' or '?' glob. Anything else fails closed.
const isRepoPath = p => isText(p) && !p.startsWith('/') && !/[*?]/.test(p) && p.replace(/\/+$/, '').split('/').every(s => !['', '.', '..'].includes(s))
const errorOf = e => String(e?.message || e || 'unknown error')
const fail = message => { throw new Error(message) }
const listOf = (value, valid, what) => (Array.isArray(value) && value.every(valid) ? value : fail(`${what} must be an array of valid entries`))
const parseJson = (text, what) => { try { return JSON.parse(text) } catch (e) { return fail(`${what} is not valid JSON: ${errorOf(e)}`) } }
const parseObject = (text, what) => { const value = parseJson(text, what); return isObject(value) ? value : fail(`${what} must be a JSON object`) }

// The one parser of a policy file. null (no file) gives the defaults; '' is invalid.
function validatePolicy(policyText, defaultBranch) {
  try {
    if (!isText(defaultBranch)) fail('defaultBranch must be a non-empty string')
    if (policyText !== null && typeof policyText !== 'string') fail('policy text must be a string or null')
    const raw = policyText === null ? { version: 1 } : parseObject(policyText, POLICY_FILE)
    const unknown = Object.keys(raw).filter(k => !KEYS.includes(k))
    if (unknown.length) fail(`${POLICY_FILE} has unknown keys: ${unknown.join(', ')}`)
    if (raw.version !== 1) fail(`${POLICY_FILE} version must be 1`)
    const config = { autoMerge: true, productionBranches: [defaultBranch], requiredChecks: [], protected: [], guarded: [], hashPins: [], mergeMethod: null, carryOver: true, ...raw }
    for (const k of ['autoMerge', 'carryOver']) if (typeof config[k] !== 'boolean') fail(`${k} must be a boolean`)
    for (const k of ['productionBranches', 'requiredChecks']) listOf(config[k], isText, k)
    for (const k of ['protected', 'guarded']) listOf(config[k], isRepoPath, k)
    const pin = e => isObject(e) && Object.keys(e).length === 2 && isRepoPath(e.manifest) && isText(e.pathField)
    listOf(config.hashPins, pin, 'hashPins ({ manifest, pathField })')
    if (![null, 'merge', 'squash'].includes(config.mergeMethod)) fail("mergeMethod must be 'merge', 'squash' or null")
    return { ok: true, config }
  } catch (e) { return { ok: false, error: errorOf(e) } }
}

// frozen and writable from one autobuild.json text. null (no file) gives []. Like autobuild
// (config.mjs:183) frozen also holds featuresFile and stateDir; its entries must be literal paths.
function autobuildLists(text, what) {
  if (text === null) return { frozen: [], writable: [] }
  if (typeof text !== 'string') fail(`${what} must be a string or null`)
  const raw = parseObject(text, what)
  const list = (k, valid) => (Object.hasOwn(raw, k) ? listOf(raw[k], valid, `${what} ${k}`) : [])
  const implicit = listOf([raw.featuresFile ?? 'features.json', raw.stateDir ?? '.harness'], isRepoPath, `${what} featuresFile and stateDir`)
  return { frozen: [...implicit, ...list('frozen', isRepoPath)], writable: list('writable', x => typeof x === 'string') }
}

// Every value[field] at any depth whose object also has a string sha256.
function pinnedPaths(value, field, out = []) {
  if (Array.isArray(value)) for (const v of value) pinnedPaths(v, field, out)
  else if (isObject(value)) {
    if (typeof value.sha256 === 'string' && typeof value[field] === 'string') out.push(value[field])
    for (const v of Object.values(value)) pinnedPaths(v, field, out)
  }
  return out
}

export function buildPolicy(input) {
  try {
    const { policyText, baseAutobuildText, headAutobuildText, manifestTexts, defaultBranch } = input
    const checked = validatePolicy(policyText, defaultBranch)
    if (!checked.ok) return checked
    const { config } = checked
    const plain = isObject(manifestTexts) && [Object.prototype, null].includes(Object.getPrototypeOf(manifestTexts))
    if (!plain) fail('manifestTexts must be a plain object') // a Map or class instance is refused
    const base = autobuildLists(baseAutobuildText, 'base autobuild.json')
    const head = autobuildLists(headAutobuildText, 'head autobuild.json')
    // Union first, then the base writable exceptions by exact match. Head writable never un-freezes.
    const frozen = [...base.frozen, ...head.frozen].filter(p => !base.writable.includes(p))
    const pins = config.hashPins.flatMap(({ manifest, pathField }) => {
      const text = Object.hasOwn(manifestTexts, manifest) ? manifestTexts[manifest] : null
      if (typeof text !== 'string') fail(`hash-pin manifest ${manifest} is absent`)
      return [...pinnedPaths(parseJson(text, manifest), pathField), manifest]
    })
    const unique = list => [...new Set(list)]
    const { autoMerge, productionBranches, requiredChecks, mergeMethod, carryOver } = config
    return { ok: true, policy: { autoMerge, productionBranches, requiredChecks, mergeMethod, carryOver,
      guarded: unique([...GUARDED, ...config.guarded]), protected: unique([...PROTECTED, ...config.protected, ...frozen, ...pins]) } }
  } catch (e) { return { ok: false, error: errorOf(e) } }
}

// 'guarded', 'protected' or null. An entry matches itself and, as a directory, its children.
// Case-folded, so '.Claude/x' still counts on a case-insensitive checkout; it only adds matches.
export function classifyPath(policy, path) {
  if (typeof path !== 'string' || path === '') throw new TypeError('classifyPath needs a non-empty path string')
  const p = path.toLowerCase()
  const hit = entries => entries.some(entry => { const e = entry.replace(/\/+$/, '').toLowerCase(); return p === e || p.startsWith(`${e}/`) })
  if (hit(policy.guarded)) return 'guarded'
  return hit(policy.protected) ? 'protected' : null
}

// The text of path at commit sha, or null when the commit has no such path. Throws when
// git cannot prove absence: a missing blob (exit 1) or tree (128 with ls-tree failing) is corruption.
function readAt(repo, sha, path) {
  const probe = git(repo, ['cat-file', '-e', `${sha}:${path}`])
  if (!probe.error && probe.status === 0) {
    const shown = git(repo, ['show', `${sha}:${path}`])
    if (shown.error || shown.status !== 0) fail(`cannot read ${path} at ${sha}`)
    return shown.stdout
  }
  if (!probe.error && probe.status === 128) {
    const listed = git(repo, ['ls-tree', '--full-tree', sha, '--', path])
    if (!listed.error && listed.status === 0 && listed.stdout === '') return null
  }
  fail(`cannot tell whether ${path} exists at ${sha}`)
}

// commitOf would read an undefined ref as a branch named 'undefined', so the type is checked first.
function resolveRef(repo, ref, what) {
  if (!isText(ref) || ref.startsWith('-')) fail(`${what} must be a non-empty ref not starting with '-'`)
  return commitOf(repo, ref) || fail(`${what} ${ref} is not a commit`)
}

// Reads the policy, its manifests and autobuild.json from git refs only, never the working tree.
export function readRepoPolicy(repo, options) {
  try {
    const { baseRef, headRef, defaultBranch } = options
    const base = resolveRef(repo, baseRef, 'baseRef')
    const head = headRef === undefined ? null : resolveRef(repo, headRef, 'headRef')
    const policyText = readAt(repo, base, POLICY_FILE)
    const checked = validatePolicy(policyText, defaultBranch)
    if (!checked.ok) return checked
    const manifestTexts = Object.create(null) // an absent manifest stays out, so buildPolicy refuses it
    for (const { manifest } of checked.config.hashPins) { const text = readAt(repo, base, manifest); if (text !== null) manifestTexts[manifest] = text }
    const autobuildAt = sha => (sha === null ? null : readAt(repo, sha, 'autobuild.json')) // base first, then head
    return buildPolicy({ policyText, baseAutobuildText: autobuildAt(base), headAutobuildText: autobuildAt(head), manifestTexts, defaultBranch })
  } catch (e) { return { ok: false, error: errorOf(e) } }
}
