// repo-policy.mjs - a repo's merge policy: .pandastack/merge-policy.json at the base ref,
// plus built-in guarded and protected paths, autobuild.json frozen paths and hash-pinned
// files. Every invalid or unreadable input fails closed as { ok: false, error }.
import { spawnSync } from 'node:child_process'
import { git as rawGit } from '../../../build/skills/build-app/driver/proc.mjs'
import { gitEnv } from './git-env.mjs'
import { CONFIG_FILE, DEFAULTS as AUTOBUILD } from '../../../autobuild/tool/lib/config.mjs'

// The repo's own hooks and fsmonitor never run for these reads; pathspecs are literal.
const SAFE_GIT = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false']
// Replacement refs are ignored, so a commit id names one tree however refs/replace changes meanwhile.
const GIT_ARGS = [...SAFE_GIT, '--no-replace-objects', '--literal-pathspecs']
const git = (repo, args) => rawGit(repo, [...GIT_ARGS, ...args], { timeoutMs: 15_000, env: gitEnv() })
const POLICY_FILE = '.pandastack/merge-policy.json'
const GUARDED = ['.github/', '.pandastack/', 'CODEOWNERS', '.claude/', '.codex/', '.githooks/', '.husky/']
const PROTECTED = ['CLAUDE.md', 'AGENTS.md', CONFIG_FILE]
const KEYS = ['version', 'autoMerge', 'productionBranches', 'requiredChecks', 'protected', 'guarded', 'hashPins', 'mergeMethod', 'carryOver']
const isObject = x => x !== null && typeof x === 'object' && !Array.isArray(x)
const isText = x => typeof x === 'string' && x.length > 0
// One canonical form for every path, from every source, so it can match a path git lists:
// no NUL or other control character or lone surrogate, no leading '/', no empty, '.' or '..' segment, no '*' or
// '?' glob. A directory may end in ONE '/'; a file (manifest, pinned path) may not. Else fail closed.
const canonical = (p, dirAllowed) => isText(p) && !/[\u0000-\u001f\u007f*?]|\p{Cs}/u.test(p) && !p.startsWith('/') &&
  (dirAllowed ? p.replace(/\/$/, '') : p).split('/').every(s => !['', '.', '..'].includes(s))
const isRepoPath = p => canonical(p, true)
const isFilePath = p => canonical(p, false)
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
    const pin = e => isObject(e) && Object.keys(e).length === 2 && isFilePath(e.manifest) && isText(e.pathField)
    listOf(config.hashPins, pin, 'hashPins ({ manifest, pathField })')
    if (![null, 'merge', 'squash'].includes(config.mergeMethod)) fail("mergeMethod must be 'merge', 'squash' or null")
    return { ok: true, config }
  } catch (e) { return { ok: false, error: errorOf(e) } }
}

// frozen and writable from one autobuild.json text. null (no file) gives []. Like autobuild
// (config.mjs:183) frozen also holds featuresFile and stateDir; its entries must be literal paths.
// An omitted key takes autobuild's own default (config.mjs DEFAULTS); a present one must be valid.
function autobuildLists(text, what) {
  if (text === null) return { implicit: [], frozen: [], writable: [] }
  if (typeof text !== 'string') fail(`${what} must be a string or null`)
  const raw = parseObject(text, what)
  const own = k => (Object.hasOwn(raw, k) ? raw[k] : AUTOBUILD[k])
  const implicit = listOf([own('featuresFile'), own('stateDir')], isRepoPath, `${what} featuresFile and stateDir`)
  return { implicit, frozen: listOf(own('frozen'), isRepoPath, `${what} frozen`),
    writable: listOf(own('writable'), x => typeof x === 'string', `${what} writable`) }
}

// Every value[field] at any depth whose object also has a string sha256. A present sha256
// that is not a string, or a pin whose field is not a canonical file path, is refused, never skipped.
function pinnedPaths(value, field, manifest, out = []) {
  if (Array.isArray(value)) for (const v of value) pinnedPaths(v, field, manifest, out)
  else if (isObject(value)) {
    if (Object.hasOwn(value, 'sha256') && typeof value.sha256 !== 'string') fail(`${manifest} has a non-string sha256`)
    if (typeof value.sha256 === 'string' && Object.hasOwn(value, field)) {
      if (!isFilePath(value[field])) fail(`${manifest} pins an invalid path ${JSON.stringify(value[field])}`)
      out.push(value[field])
    }
    for (const v of Object.values(value)) pinnedPaths(v, field, manifest, out)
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
    // Union first, then the base writable exceptions by exact match. Head writable never un-freezes,
    // nor does a writable 'dir/' or anything un-freeze featuresFile and stateDir: autobuild's gate and
    // guard still freeze those (gate.mjs:52-55, guard.mjs:59-60), so the policy must too.
    const unfrozen = p => base.writable.includes(p) && !p.endsWith('/')
    const frozen = [...base.implicit, ...head.implicit, ...[...base.frozen, ...head.frozen].filter(p => !unfrozen(p))]
    const pins = config.hashPins.flatMap(({ manifest, pathField }) => {
      const text = Object.hasOwn(manifestTexts, manifest) ? manifestTexts[manifest] : null
      if (typeof text !== 'string') fail(`hash-pin manifest ${manifest} is absent`)
      const pinned = pinnedPaths(parseJson(text, manifest), pathField, manifest)
      if (!pinned.length) fail(`hash-pin manifest ${manifest} pins no ${pathField} path`) // a mistyped pathField
      return [...pinned, manifest]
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
  const hit = entries => entries.some(entry => { const e = entry.replace(/\/$/, '').toLowerCase(); return p === e || p.startsWith(`${e}/`) })
  if (hit(policy.guarded)) return 'guarded'
  return hit(policy.protected) ? 'protected' : null
}

// Strict UTF-8 that keeps a BOM, so JSON.parse refuses what autobuild's own reader refuses.
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
// The text of path in tree, or null when the tree has no such path. Throws when git cannot
// prove absence: a missing blob (exit 1) or tree (128 with ls-tree failing) is corruption.
function readAt(repo, tree, path) {
  const probe = git(repo, ['cat-file', '-e', `${tree}:${path}`])
  if (!probe.error && probe.status === 0) {
    // Raw bytes: the shared helper decodes leniently, turning a bad byte into U+FFFD.
    const shown = spawnSync('git', ['-C', repo, ...GIT_ARGS, 'cat-file', 'blob', `${tree}:${path}`], { env: gitEnv(), maxBuffer: 256 * 1024 * 1024, timeout: 15_000 })
    if (shown.error || shown.status !== 0) fail(`cannot read ${path} at ${tree}`)
    try { return UTF8.decode(shown.stdout) } catch { return fail(`${path} at ${tree} is not valid UTF-8`) }
  }
  if (!probe.error && probe.status === 128) {
    const listed = git(repo, ['ls-tree', '--full-tree', tree, '--', path])
    if (!listed.error && listed.status === 0 && listed.stdout === '') return null
  }
  fail(`cannot tell whether ${path} exists at ${tree}`)
}

// The tree of the commit ref names, resolved once: every later read uses this id. An undefined
// ref would read as a branch named 'undefined', so the type is checked first.
function resolveTree(repo, ref, what) {
  if (!isText(ref) || ref.startsWith('-')) fail(`${what} must be a non-empty ref not starting with '-'`)
  const id = spec => { const r = git(repo, ['rev-parse', '--verify', '--quiet', spec]); return r.ok && /^[0-9a-f]{40,64}$/.test(r.stdout.trim()) ? r.stdout.trim() : null }
  const commit = id(`${ref}^{commit}`) || fail(`${what} ${ref} is not a commit`)
  return id(`${commit}^{tree}`) || fail(`cannot read the tree of ${what} ${ref}`)
}

// Reads the policy, its manifests and autobuild.json from git refs only, never the working tree.
export function readRepoPolicy(repo, options) {
  try {
    const { baseRef, headRef, defaultBranch } = options
    const base = resolveTree(repo, baseRef, 'baseRef')
    const head = headRef === undefined ? null : resolveTree(repo, headRef, 'headRef')
    const policyText = readAt(repo, base, POLICY_FILE)
    const checked = validatePolicy(policyText, defaultBranch)
    if (!checked.ok) return checked
    const manifestTexts = Object.create(null) // an absent manifest stays out, so buildPolicy refuses it
    for (const { manifest } of checked.config.hashPins) { const text = readAt(repo, base, manifest); if (text !== null) manifestTexts[manifest] = text }
    const autobuildAt = tree => (tree === null ? null : readAt(repo, tree, CONFIG_FILE)) // base first, then head
    return buildPolicy({ policyText, baseAutobuildText: autobuildAt(base), headAutobuildText: autobuildAt(head), manifestTexts, defaultBranch })
  } catch (e) { return { ok: false, error: errorOf(e) } }
}
