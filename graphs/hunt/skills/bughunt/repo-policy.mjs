// repo-policy.mjs - a repo's merge policy: .pandastack/merge-policy.json at the base ref,
// plus built-in guarded and protected paths, autobuild.json frozen paths and hash-pinned
// files. Every invalid or unreadable input fails closed as { ok: false, error }.
import { isAbsolute } from 'node:path'
import { safeGit as git } from './git-env.mjs' // every git call: scrubbed env, literal pathspecs, no replace refs
import { foldPath, pathProblem } from './repo-path.mjs' // every configured path: one rule, one fold
import { CONFIG_FILE, DEFAULTS as AUTOBUILD } from '../../../autobuild/tool/lib/config.mjs'

const POLICY_FILE = '.pandastack/merge-policy.json'
// Every place GitHub reads repository control from (.github/ holds workflows, actions, dependabot and one of
// the three CODEOWNERS locations), then this policy's own directory and the agents' and git hooks' config.
// The merge guard's own paths: the hunt graph (its agents, the bughunt skill and the review gate), the release
// graph (its merger and this policy's evaluator), the findings skill, and what installs them. A change to the
// guard always goes to a person, so its code and its agents' instructions are guarded by this one list.
const GUARD_PATHS = ['graphs/hunt/', 'graphs/release/', 'core/skills/findings/', 'install.sh', 'settings.json']
const GUARDED = ['.github/', 'CODEOWNERS', 'docs/CODEOWNERS', '.pandastack/', '.claude/', '.codex/', '.githooks/', '.husky/', ...GUARD_PATHS]
const PROTECTED = ['CLAUDE.md', 'AGENTS.md', CONFIG_FILE]
const KEYS = ['version', 'autoMerge', 'productionBranches', 'requiredChecks', 'protected', 'guarded', 'hashPins', 'mergeMethod', 'carryOver', 'listedFindings']
const isObject = x => x !== null && typeof x === 'object' && !Array.isArray(x)
const isText = x => typeof x === 'string' && x.length > 0
// Every configured path is compared literally, as git lists paths (autobuild passes frozen entries to git
// as pathspecs, so a glob or magic entry would mean something else there): repo-path.mjs refuses those.
const isRepoPath = p => pathProblem(p) === null
const isFilePath = p => pathProblem(p, { dir: false }) === null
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
    const config = { autoMerge: true, productionBranches: [defaultBranch], requiredChecks: [], protected: [], guarded: [], hashPins: [], mergeMethod: null, carryOver: true, listedFindings: false, ...raw }
    // autoMerge: false (off), true (the conditional rule) or "all" (any PR an agent opens into a non-production branch).
    if (![true, false, 'all'].includes(config.autoMerge)) fail('autoMerge must be true, false or "all"')
    if (typeof config.carryOver !== 'boolean') fail('carryOver must be a boolean')
    // listedFindings: a hunt that is not a pass may still merge when its open findings are all listed (merge-policy.mjs).
    if (typeof config.listedFindings !== 'boolean') fail('listedFindings must be a boolean')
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

// Every value[field] at any depth whose object also has a string sha256, in document order. A present
// sha256 that is not a string, or a pin whose field is not a canonical file path, is refused, never skipped.
// An explicit stack, not recursion: any nesting JSON.parse accepts is walked without a stack overflow.
function pinnedPaths(root, field, manifest) {
  const out = [], stack = [root]
  const pushAll = list => { for (let i = list.length - 1; i >= 0; i--) stack.push(list[i]) }
  while (stack.length) {
    const value = stack.pop()
    if (Array.isArray(value)) pushAll(value)
    else if (isObject(value)) {
      if (Object.hasOwn(value, 'sha256') && typeof value.sha256 !== 'string') fail(`${manifest} has a non-string sha256`)
      if (typeof value.sha256 === 'string' && Object.hasOwn(value, field)) {
        if (!isFilePath(value[field])) fail(`${manifest} pins an invalid path ${JSON.stringify(value[field])}`)
        out.push(value[field])
      }
      pushAll(Object.values(value))
    }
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
    const { autoMerge, productionBranches, requiredChecks, mergeMethod, carryOver, listedFindings } = config
    return { ok: true, policy: { autoMerge, productionBranches, requiredChecks, mergeMethod, carryOver, listedFindings,
      guarded: unique([...GUARDED, ...config.guarded]), protected: unique([...PROTECTED, ...config.protected, ...frozen, ...pins]) } }
  } catch (e) { return { ok: false, error: errorOf(e) } }
}

// 'guarded', 'protected' or null. An entry matches itself and, as a directory, its children, under the
// shared fold (repo-path.mjs), so a case or normalization variant of a protected name is still protected.
export function classifyPath(policy, path) {
  if (typeof path !== 'string' || path === '') throw new TypeError('classifyPath needs a non-empty path string')
  const p = foldPath(path)
  const hit = entries => entries.some(entry => { const e = foldPath(entry.replace(/\/$/, '')); return p === e || p.startsWith(`${e}/`) })
  if (hit(policy.guarded)) return 'guarded'
  return hit(policy.protected) ? 'protected' : null
}

// Strict UTF-8 that keeps a BOM, so JSON.parse refuses what autobuild's own reader refuses.
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const MAX_BLOB = 16 * 1024 * 1024
// One `ls-tree --long -z` entry: mode, type, object id, size ('-' for a submodule), then the name.
const ENTRY = /^(\d{6}) (\w+) ([0-9a-f]{40,64}) +(\d+|-)\t(.*)$/s

// The entries of one tree object. Throws when git cannot list it (a missing object is corruption).
// --full-tree: ls-tree otherwise lists only what lies under the directory git runs in, even for a tree id.
function children(repo, id) {
  const listed = git(repo, ['ls-tree', '--full-tree', '--long', '-z', id])
  if (!listed.ok) fail(`cannot list tree ${id}: ${listed.error}`)
  return listed.stdout.split('\0').filter(Boolean).map(line => {
    const [, mode, type, oid, size, name] = ENTRY.exec(line) || fail(`cannot read a tree entry of ${id}`)
    return { mode, type, oid, size, name }
  })
}

// The text of path in tree, or null when the path is absent. The tree is walked one name at a time, so
// every step is checked: a name with a case or Unicode variant beside it fails (a case-insensitive
// checkout cannot tell which one a tool opens), a parent that is not a directory (a symlink or submodule)
// fails, and only a regular file of at most MAX_BLOB bytes is read: a symlink would yield its link text,
// not the file autobuild opens through it. Anything git cannot list or show throws.
function readAt(repo, tree, path) {
  const names = path.split('/')
  let dir = tree
  for (const [i, name] of names.entries()) {
    const here = children(repo, dir), where = names.slice(0, i + 1).join('/')
    const variant = here.find(e => e.name !== name && foldPath(e.name) === foldPath(name))
    if (variant) fail(`${where} at ${tree} has a variant ${JSON.stringify(variant.name)} that a case-insensitive checkout cannot tell apart`)
    const entry = here.find(e => e.name === name)
    if (!entry) return null
    if (i < names.length - 1) {
      if (entry.type !== 'tree') fail(`${where} at ${tree} is not a directory, so ${path} cannot be read`)
      dir = entry.oid
      continue
    }
    if (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode)) fail(`${path} at ${tree} is not a regular file (mode ${entry.mode})`)
    if (Number(entry.size) > MAX_BLOB) fail(`${path} at ${tree} is over ${MAX_BLOB} bytes`)
    const shown = git(repo, ['cat-file', 'blob', entry.oid], { raw: true }) // raw bytes, decoded strictly below
    if (!shown.ok) fail(`cannot read ${path} at ${tree}: ${shown.error}`)
    try { return UTF8.decode(shown.stdout) } catch { return fail(`${path} at ${tree} is not valid UTF-8`) }
  }
  return null
}

// The tree of the commit ref names, resolved once: every later read uses this id. An undefined
// ref would read as a branch named 'undefined', so the type is checked first.
function resolveTree(repo, ref, what) {
  if (!isText(ref) || ref.startsWith('-')) fail(`${what} must be a non-empty ref not starting with '-'`)
  // --verify --quiet exits 1, silently, only when spec names nothing; any other failure is git's, and says so.
  const id = spec => {
    const r = git(repo, ['rev-parse', '--verify', '--quiet', spec])
    if (r.status === 1) return null
    if (!r.ok) fail(`cannot resolve ${what} ${ref}: ${r.error}`)
    return /^[0-9a-f]{40,64}$/.test(r.stdout.trim()) ? r.stdout.trim() : null
  }
  const commit = id(`${ref}^{commit}`) || fail(`${what} ${ref} is not a commit`)
  return id(`${commit}^{tree}`) || fail(`cannot read the tree of ${what} ${ref}`)
}

// Reads the policy, its manifests and autobuild.json from git refs only, never the working tree.
// The policy belongs to the whole repository, so only the root of a work tree is read: from a subdirectory
// git scopes its listings to that directory, and inside the git dir there is no work tree to speak for.
function requireRoot(repo) {
  const r = git(repo, ['rev-parse', '--is-inside-work-tree', '--show-prefix'])
  if (!r.ok || r.stdout !== 'true\n\n') fail(`${repo} is not the root of a git work tree${r.ok ? '' : `: ${r.error}`}`)
}

export function readRepoPolicy(repo, options) {
  try {
    if (!isText(repo) || !isAbsolute(repo)) fail('repo must be an absolute path') // `git -C ''` reads the current directory
    const { baseRef, headRef, defaultBranch } = options
    const base = resolveTree(repo, baseRef, 'baseRef')
    const head = headRef === undefined ? null : resolveTree(repo, headRef, 'headRef')
    requireRoot(repo)
    const policyText = readAt(repo, base, POLICY_FILE)
    const checked = validatePolicy(policyText, defaultBranch)
    if (!checked.ok) return checked
    const manifestTexts = Object.create(null) // an absent manifest stays out, so buildPolicy refuses it
    for (const { manifest } of checked.config.hashPins) { const text = readAt(repo, base, manifest); if (text !== null) manifestTexts[manifest] = text }
    const autobuildAt = tree => (tree === null ? null : readAt(repo, tree, CONFIG_FILE)) // base first, then head
    return buildPolicy({ policyText, baseAutobuildText: autobuildAt(base), headAutobuildText: autobuildAt(head), manifestTexts, defaultBranch })
  } catch (e) { return { ok: false, error: errorOf(e) } }
}
