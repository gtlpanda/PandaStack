// repo-policy.test.mjs - merge-policy builder, path classifier, base-ref git reader. Runs under node --test and the workflow harness.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test as nodeTest } from 'node:test'
import { pathToFileURL } from 'node:url'
import { test as workflowTest } from '../../../scripts/workflow-harness.mjs'
import { buildPolicy, classifyPath, readRepoPolicy } from '../skills/bughunt/repo-policy.mjs'
import { gitEnv, safeGit } from '../skills/bughunt/git-env.mjs'
import { DEFAULTS as AUTOBUILD } from '../../autobuild/tool/lib/config.mjs'

const test = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url ? nodeTest : workflowTest
const J = JSON.stringify
const P = o => J({ version: 1, ...o })
const BASE = { policyText: null, baseAutobuildText: null, headAutobuildText: null, manifestTexts: {}, defaultBranch: 'main' }
const GUARD_PATHS = ['graphs/hunt/', 'graphs/release/', 'core/skills/findings/', 'install.sh', 'settings.json']
const GUARDED = ['.github/', 'CODEOWNERS', 'docs/CODEOWNERS', '.pandastack/', '.claude/', '.codex/', '.githooks/', '.husky/', ...GUARD_PATHS]
const PROTECTED = ['CLAUDE.md', 'AGENTS.md', 'autobuild.json']
const DEFAULTS = { autoMerge: true, productionBranches: ['main'], requiredChecks: [], mergeMethod: null, carryOver: true, listedFindings: false, guarded: GUARDED, protected: PROTECTED }
const build = o => buildPolicy({ ...BASE, ...o })
const policyOf = o => { const r = build(o); assert.equal(r.ok, true, r.error); return r.policy }
// fn must not throw and must return { ok: false, error: <non-empty string> }.
function refuse(label, fn) {
  let r; assert.doesNotThrow(() => { r = fn() }, label)
  assert.ok(r?.ok === false && typeof r.error === 'string' && r.error.length > 0, `${label} must fail closed with an error`)
}
await test('an absent or version-only policy gives the documented defaults (AC1)', () => {
  assert.deepEqual(build({}), { ok: true, policy: DEFAULTS })
  assert.deepEqual(build({ policyText: '{"version":1}' }), { ok: true, policy: DEFAULTS })
})
await test('every allowed policy key is honoured and lists follow the built-ins (AC2)', () => {
  const policyText = P({ autoMerge: false, productionBranches: ['main', 'release'], requiredChecks: ['test'], protected: ['docs/', 'infra'], guarded: ['deploy/'], hashPins: [], mergeMethod: 'squash', carryOver: false, listedFindings: true })
  assert.deepEqual(policyOf({ policyText }), { autoMerge: false, productionBranches: ['main', 'release'], requiredChecks: ['test'], mergeMethod: 'squash', carryOver: false, listedFindings: true, guarded: [...GUARDED, 'deploy/'], protected: [...PROTECTED, 'docs/', 'infra'] })
  // The switch's third setting (automerge-switch S1): exactly the string "all".
  for (const autoMerge of [true, false, 'all']) assert.equal(policyOf({ policyText: P({ autoMerge }) }).autoMerge, autoMerge, J(autoMerge))
  assert.equal(policyOf({ policyText: P({ mergeMethod: null }) }).mergeMethod, null)
})
await test('invalid policy text and mistyped inputs fail closed (AC3)', () => {
  const pins = hashPins => ({ policyText: P({ hashPins }), manifestTexts: { 'm.json': J([{ path: 'a.js', sha256: 'h' }]) } })
  assert.equal(build(pins([{ manifest: 'm.json', pathField: 'path' }])).ok, true, 'a well-formed pin with this manifest passes')
  const rows = [
    ['empty file', { policyText: '' }], ['bad JSON', { policyText: '{' }], ['null root', { policyText: 'null' }],
    ['number root', { policyText: '0' }], ['array root', { policyText: '[]' }], ['no version', { policyText: '{}' }],
    ['version 2', { policyText: J({ version: 2 }) }], ['string version', { policyText: J({ version: '1' }) }],
    ['unknown key', { policyText: P({ extra: 1 }) }], ['string autoMerge', { policyText: P({ autoMerge: 'yes' }) }],
    ...['All', 'ALL', ' all', '', 1, null, ['all']].map(v => [`autoMerge ${J(v)}`, { policyText: P({ autoMerge: v }) }]),
    ...[[1], null, 0, {}, [['main']]].map(v => [`productionBranches ${J(v)}`, { policyText: P({ productionBranches: v }) }]),
    ['requiredChecks [2]', { policyText: P({ requiredChecks: [2] }) }],
    ...[['../x'], ['a/../b'], ['/etc'], [''], ['./x'], ['.'], ['a//b'], ['src/*.js'], ['a?b']].map(v => [`protected ${J(v)}`, { policyText: P({ protected: v }) }]),
    ['guarded [null]', { policyText: P({ guarded: [null] }) }], ['guarded ["./ops"]', { policyText: P({ guarded: ['./ops'] }) }],
    ['manifest ./m.json', { policyText: P({ hashPins: [{ manifest: './m.json', pathField: 'path' }] }), manifestTexts: { './m.json': '{}' } }],
    ['hashPin without pathField', pins([{ manifest: 'm.json' }])],
    ['hashPin with an extra key', pins([{ manifest: 'm.json', pathField: 'path', extra: 1 }])],
    ['mergeMethod rebase', { policyText: P({ mergeMethod: 'rebase' }) }], ['string carryOver', { policyText: P({ carryOver: 'no' }) }], ['string listedFindings', { policyText: P({ listedFindings: 'true' }) }],
    ['undefined policyText', { policyText: undefined }], ['number policyText', { policyText: 5 }],
    ['undefined baseAutobuildText', { baseAutobuildText: undefined }], ['number headAutobuildText', { headAutobuildText: 5 }],
    ['empty defaultBranch', { defaultBranch: '' }], ['Map manifestTexts', { manifestTexts: new Map() }],
  ]
  for (const [label, o] of rows) refuse(label, () => build(o))
  refuse('no argument', () => buildPolicy(undefined))
})
await test('frozen is the base-and-head union minus exact base writable entries (AC4)', () => {
  const prot = policyOf({ baseAutobuildText: J({ frozen: ['a', 'b', 'x'], writable: ['b', 'x/y'] }), headAutobuildText: J({ frozen: ['c', 'b'], writable: ['c', 'a'] }) }).protected
  for (const p of ['a', 'c', 'x']) assert.ok(prot.includes(p), `${p} stays frozen`)
  assert.ok(!prot.includes('b'), 'base writable b removes the head frozen b')
  assert.deepEqual(policyOf({ baseAutobuildText: '{}' }).protected, [...PROTECTED, 'features.json', '.harness'], 'autobuild always freezes these (config.mjs:183)')
  const named = policyOf({ headAutobuildText: J({ featuresFile: 'f.json', stateDir: '.st' }) }).protected
  for (const p of ['f.json', '.st']) assert.ok(named.includes(p), p)
})
await test('an invalid autobuild.json at either ref fails closed (AC5)', () => {
  for (const [label, o] of [
    ['base bad JSON', { baseAutobuildText: '{' }], ['head bad JSON', { headAutobuildText: '{' }], ['base array', { baseAutobuildText: '[]' }],
    ['base frozen string', { baseAutobuildText: J({ frozen: 'x' }) }], ['base frozen [1]', { baseAutobuildText: J({ frozen: [1] }) }],
    ['base writable object', { baseAutobuildText: J({ writable: {} }) }], ['head frozen null', { headAutobuildText: J({ frozen: null }) }],
    ['head writable string', { headAutobuildText: J({ writable: 'x' }) }], ['base frozen glob', { baseAutobuildText: J({ frozen: ['.env*'] }) }],
    ['head frozen ./x', { headAutobuildText: J({ frozen: ['./x'] }) }], ['featuresFile 5', { baseAutobuildText: J({ featuresFile: 5 }) }],
  ]) refuse(label, () => build(o))
})
await test('hash pins come from sha256-pinned objects at any depth, plus the manifest itself (AC6)', () => {
  const files = [{ path: 'a.js', sha256: 'h' }, { path: 'b.js' }, { deep: [{ inner: { path: 'c.js', sha256: 'h' } }] }]
  const prot = policyOf({ policyText: P({ hashPins: [{ manifest: 'pins/m.json', pathField: 'path' }] }), manifestTexts: { 'pins/m.json': J({ files }) } }).protected
  for (const p of ['a.js', 'c.js', 'pins/m.json']) assert.ok(prot.includes(p), `${p} is pinned`)
  assert.ok(!prot.includes('b.js'), 'b.js is not pinned')
})
// Hunt family F1-F4, F6: every path, at every source, has one canonical form, and a present-but-wrong field is refused.
await test('every path is canonical and git-listable, and present-but-wrong fields are refused (hunt F1, F2, F4)', () => {
  const pin = (path, extra = {}) => ({ policyText: P({ hashPins: [{ manifest: 'm.json', pathField: 'path' }] }), manifestTexts: { 'm.json': J([{ path, sha256: 'h', ...extra }]) } })
  const bad = ['infra\u0000', 'a\u0001b', 'x\n', 'a\u007f', 'docs//', 'a\ud800b']
  for (const [label, o] of [
    ['featuresFile null', { baseAutobuildText: J({ featuresFile: null }) }], ['stateDir null', { headAutobuildText: J({ stateDir: null }) }],
    ['stateDir a//', { baseAutobuildText: J({ stateDir: 'a//' }) }], ['writable null', { baseAutobuildText: J({ writable: null }) }],
    ...bad.map(v => [`protected ${J(v)}`, { policyText: P({ protected: [v] }) }]), ...bad.map(v => [`guarded ${J(v)}`, { policyText: P({ guarded: [v] }) }]),
    ...bad.map(v => [`frozen ${J(v)}`, { baseAutobuildText: J({ frozen: [v] }) }]),
    ...['./src/app.js', '../x', '/abs', 'a/*.js', 'dir/', 'a\u0000', 5, null].map(v => [`pinned path ${J(v)}`, pin(v)]),
    ...[null, 1, {}].map(v => [`pin sha256 ${J(v)}`, pin('a.js', { sha256: v })]),
    ['pathField matching no pin', { policyText: P({ hashPins: [{ manifest: 'm.json', pathField: 'file' }] }), manifestTexts: { 'm.json': J([{ path: 'a.js', sha256: 'h' }]) } }],
    ['manifest m.json/', { policyText: P({ hashPins: [{ manifest: 'm.json/', pathField: 'path' }] }), manifestTexts: { 'm.json/': '{}' } }],
  ]) refuse(label, () => build(o))
  assert.ok(policyOf(pin('src/app.js')).protected.includes('src/app.js'))
  assert.equal(classifyPath(policyOf({ policyText: P({ protected: ['docs/'] }) }), 'docs/a.md'), 'protected')
})
await test("an omitted writable takes autobuild's own default exceptions; an explicit [] keeps none (hunt F6)", () => {
  assert.ok(AUTOBUILD.writable.length > 0, 'autobuild has default writable entries')
  const frozen = [...AUTOBUILD.writable, 'X']
  const omitted = policyOf({ baseAutobuildText: J({ frozen }) }).protected
  for (const p of AUTOBUILD.writable) assert.ok(!omitted.includes(p), `${p} is writable by default, as autobuild has it`)
  assert.ok(omitted.includes('X'))
  const explicit = policyOf({ baseAutobuildText: J({ frozen, writable: [] }) }).protected
  for (const p of frozen) assert.ok(explicit.includes(p), `${p} stays frozen with writable []`)
  for (const p of [AUTOBUILD.featuresFile, AUTOBUILD.stateDir]) assert.ok(omitted.includes(p), `implicit ${p}`)
  // autobuild's gate and guard still freeze these whatever writable says (gate.mjs:52-55, guard.mjs:59-60)
  const implicit = policyOf({ baseAutobuildText: J({ writable: [AUTOBUILD.featuresFile, AUTOBUILD.stateDir] }) })
  for (const p of [AUTOBUILD.featuresFile, AUTOBUILD.stateDir]) assert.equal(classifyPath(implicit, p), 'protected', `writable never un-freezes implicit ${p}`)
  assert.equal(classifyPath(policyOf({ baseAutobuildText: J({ frozen: ['spec/'], writable: ['spec/'] }) }), 'spec/a.md'), 'protected', 'a writable dir/ never un-freezes')
})
await test('an absent, invalid or inherited-key manifest fails closed (AC7)', () => {
  const pin = manifest => P({ hashPins: [{ manifest, pathField: 'path' }] })
  for (const [label, manifestTexts] of [['absent', {}], ['null', { 'm.json': null }], ['bad JSON', { 'm.json': '{' }], ['number', { 'm.json': 5 }]]) refuse(`manifest ${label}`, () => build({ policyText: pin('m.json'), manifestTexts }))
  refuse('inherited constructor key', () => build({ policyText: pin('constructor') }))
})
await test('classifyPath matches exactly or at a "/" boundary, guarded before protected (AC8, AC9)', () => {
  const def = policyOf({}), variant = policyOf({ policyText: P({ protected: ['infra/'], guarded: ['ops'] }) })
  const overlap = policyOf({ policyText: P({ protected: ['.github/workflows'], guarded: ['deploy/'] }) })
  const frozen = policyOf({ baseAutobuildText: J({ frozen: ['f'] }) })
  for (const [name, policy, path, want] of [
    ['def', def, '.github/workflows/x.yml', 'guarded'], ['variant', variant, '.github/workflows/x.yml', 'guarded'],
    ['def', def, '.githubx/a', null], ['def', def, 'CLAUDE.md', 'protected'], ['def', def, 'docs/CLAUDE.md', null],
    ['def', def, 'CLAUDE.md.bak', null], ['def', def, 'CODEOWNERS', 'guarded'], ['def', def, 'src/app.js', null],
    ['variant', variant, 'infra', 'protected'], ['variant', variant, 'infra/main.tf', 'protected'], ['variant', variant, 'infrastructure/x', null],
    ['variant', variant, 'ops', 'guarded'], ['variant', variant, 'ops/x', 'guarded'], ['variant', variant, 'opsx/a', null],
    ['def', def, '.Claude/settings.json', 'guarded'], ['def', def, 'claude.md', 'protected'], ['overlap', overlap, '.github/workflows/x.yml', 'guarded'], ['overlap', overlap, 'deploy/prod.yml', 'guarded'], ['frozen', frozen, 'f/x', 'protected'],
  ]) assert.equal(classifyPath(policy, path), want, `${name} ${path}`)
  for (const v of ['', 5, null]) assert.throws(() => classifyPath(def, v), TypeError, J(v))
})
await test('SAFE_GIT is the same literal as evidence.mjs (the frozen drift test there does not list this file)', () => {
  const line = f => readFileSync(new URL(`../skills/bughunt/${f}`, import.meta.url), 'utf8').match(/^const SAFE_GIT = .*$/m)?.[0]
  assert.ok(line('evidence.mjs')); assert.equal(line('git-env.mjs'), line('evidence.mjs'))
})

// The fixture's git gets the same scrubbed environment as the module (hunt F9), read per call.
const AUTHOR = { GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' }
// Sets vars in process.env for fn, then restores each to its earlier value.
function withEnv(vars, fn) {
  const saved = Object.fromEntries(Object.keys(vars).map(k => [k, process.env[k]]))
  Object.assign(process.env, vars)
  try { return fn() } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } }
}
const POLICY = '.pandastack/merge-policy.json'
// A temp repo on main. write(files) writes each file (null deletes); commit(files) also commits and returns the SHA. No gc: objects stay loose.
function repoFixture(work) {
  const repo = mkdtempSync(join(realpathSync(tmpdir()), 'repo-policy-'))
  const git = (...args) => { const r = spawnSync('git', args, { cwd: repo, env: { ...gitEnv(), ...AUTHOR }, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim() }
  const put = (file, text) => { if (text === null) return rmSync(file); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }
  const write = files => { for (const [path, text] of Object.entries(files)) put(join(repo, path), text) }
  const commit = files => { write(files); git('add', '-A'); git('commit', '-qm', 'fixture'); return git('rev-parse', 'HEAD') }
  try { git('init', '-q', '-b', 'main'); work({ repo, git, write, commit }) } finally { rmSync(repo, { recursive: true, force: true }) }
}
const readOk = (repo, options) => { let r; assert.doesNotThrow(() => { r = readRepoPolicy(repo, options) }); assert.equal(r?.ok, true, r?.error); return r.policy }
await test('the policy is read from the base ref, never from the head or the working tree (AC10)', () => {
  for (const [atBase, later] of [[true, false], [false, true]]) repoFixture(({ repo, commit, write }) => {
    const base = commit({ [POLICY]: P({ autoMerge: atBase }) })
    commit({ [POLICY]: P({ autoMerge: later }) })
    write({ [POLICY]: `${P({ autoMerge: later })}\n` })
    assert.equal(readOk(repo, { baseRef: base, headRef: 'HEAD', defaultBranch: 'main' }).autoMerge, atBase)
  })
})
await test('a policy absent at the base gives the defaults; headRef adds only the head frozen list (AC11)', () => repoFixture(({ repo, commit }) => {
  const base = commit({ 'README.md': 'readme\n' })
  commit({ [POLICY]: P({ autoMerge: false }), 'autobuild.json': J({ frozen: ['h'] }) })
  const withHead = readOk(repo, { baseRef: base, headRef: 'HEAD', defaultBranch: 'trunk' })
  assert.equal(withHead.autoMerge, true); assert.deepEqual(withHead.productionBranches, ['trunk'])
  assert.ok(withHead.protected.includes('h'), 'head frozen h with headRef')
  assert.ok(!readOk(repo, { baseRef: base, defaultBranch: 'trunk' }).protected.includes('h'), 'no head frozen without headRef')
}))
await test('hash-pin manifests are read at the base; an absent one fails closed (AC12)', () => {
  repoFixture(({ repo, commit }) => {
    const base = commit({ [POLICY]: P({ hashPins: [{ manifest: 'pins.json', pathField: 'path' }] }), 'pins.json': J([{ path: 'p.js', sha256: 'h' }]) })
    commit({ 'pins.json': null })
    const prot = readOk(repo, { baseRef: base, headRef: 'HEAD', defaultBranch: 'main' }).protected
    for (const p of ['p.js', 'pins.json']) assert.ok(prot.includes(p), `${p} is pinned`)
  })
  repoFixture(({ repo, commit }) => {
    const base = commit({ [POLICY]: P({ hashPins: [{ manifest: 'missing.json', pathField: 'path' }] }) })
    refuse('absent manifest', () => readRepoPolicy(repo, { baseRef: base, defaultBranch: 'main' }))
  })
})
await test('bad refs and malformed base policies fail closed without throwing (AC13)', () => repoFixture(({ repo, git, commit }) => {
  const base = commit({ 'README.md': 'readme\n' })
  git('branch', 'undefined') // a branch a stringified undefined ref would resolve to
  const rows = [
    ['no options', () => readRepoPolicy(repo)],
    ...['no-such-ref', '--output=x', '', undefined].map(baseRef => [`baseRef ${J(baseRef)}`, () => readRepoPolicy(repo, { baseRef, defaultBranch: 'main' })]),
    ...['no-such-ref', ''].map(headRef => [`headRef ${J(headRef)}`, () => readRepoPolicy(repo, { baseRef: base, headRef, defaultBranch: 'main' })]),
    ...['', 'null', '{', P({ hashPins: [null] })].map(text => [`base policy ${J(text)}`, () => readRepoPolicy(repo, { baseRef: commit({ [POLICY]: text }), defaultBranch: 'main' })]),
  ]
  for (const [label, fn] of rows) refuse(label, fn)
}))
// Hunt F3: bytes are decoded strictly; hunt F5: replacement refs never change what the base commit means.
await test('a policy blob that is not strict UTF-8, or starts with a BOM, fails closed (hunt F3)', () => {
  for (const [label, bytes] of [['Latin-1 e-acute', Buffer.from('{"version":1,"requiredChecks":["caf\xe9"]}', 'latin1')],
    ['BOM', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(P({}))])]]) repoFixture(({ repo, commit }) => {
    const base = commit({ [POLICY]: bytes })
    refuse(label, () => readRepoPolicy(repo, { baseRef: base, defaultBranch: 'main' }))
  })
  repoFixture(({ repo, commit }) => {
    const base = commit({ [POLICY]: P({ requiredChecks: ['café'] }) })
    assert.deepEqual(readOk(repo, { baseRef: base, defaultBranch: 'main' }).requiredChecks, ['café'], 'valid UTF-8 still reads')
  })
})
await test('a replacement ref for the base commit is ignored: policy, manifests and autobuild.json come from its own tree (hunt F5)', () => repoFixture(({ repo, git, commit }) => {
  const files = (autoMerge, pinned) => ({ [POLICY]: P({ autoMerge, hashPins: [{ manifest: 'pins.json', pathField: 'path' }] }), 'pins.json': J([{ path: pinned, sha256: 'h' }]), 'autobuild.json': J({ frozen: [`${pinned}.frozen`] }) })
  const base = commit(files(false, 'orig.js'))
  const other = commit(files(true, 'swap.js'))
  git('replace', base, other)
  const policy = readOk(repo, { baseRef: base, defaultBranch: 'main' })
  assert.equal(policy.autoMerge, false)
  for (const p of ['orig.js', 'orig.js.frozen']) assert.ok(policy.protected.includes(p), p)
  for (const p of ['swap.js', 'swap.js.frozen']) assert.ok(!policy.protected.includes(p), p)
}))
await test("a hook's GIT_DIR or GIT_COMMON_DIR never redirects the read to another repo", () => repoFixture(({ repo, commit }) => {
  const base = commit({ [POLICY]: P({ autoMerge: false }) })
  repoFixture(({ repo: other, commit: commitOther }) => {
    commitOther({ [POLICY]: P({ autoMerge: true }) })
    const vars = { GIT_DIR: join(other, '.git'), GIT_COMMON_DIR: join(other, '.git'), GIT_WORK_TREE: other }
    withEnv(vars, () => assert.equal(readOk(repo, { baseRef: base, defaultBranch: 'main' }).autoMerge, false))
  })
}))
// Hunt 2 (F7-F13): one test per reader invariant (report: "P2 hunt 2 ... invariants").
await test('safeGit refuses a repo that is not an absolute path, and its env keeps no inherited GIT_ variable at all', () => {
  for (const repo of ['', '.', 'sub', undefined, 5]) { const r = safeGit(repo, ['rev-parse', 'HEAD']); assert.equal(r.ok, false, J(repo)); assert.match(r.error, /absolute/) }
  const env = withEnv({ GIT_DIR: '/nowhere', GIT_NAMESPACE: 'x', GIT_MADE_UP_LATER: 'y', GIT_EXEC_PATH: '/nowhere' }, gitEnv)
  assert.deepEqual(Object.keys(env).filter(k => k.startsWith('GIT_')).sort(), ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_NO_LAZY_FETCH'])
  assert.equal(env.GIT_NO_LAZY_FETCH, '1', 'a status read never fetches a promised object (am-carry F6)')
  repoFixture(({ repo }) => { const r = safeGit(repo, ['rev-parse', '--verify', 'no-such-ref']); assert.equal(r.ok, false); assert.equal(r.status, 128); assert.ok(r.error.length > 0, 'a git failure carries its own message') })
})
await test('an empty or relative repo path is refused, even from inside a repo (hunt F7)', () => repoFixture(({ repo, commit }) => {
  commit({ [POLICY]: P({ autoMerge: false }) })
  const url = new URL('../skills/bughunt/repo-policy.mjs', import.meta.url).href
  for (const arg of ["''", "'.'", "'sub'"]) {
    const code = `import { readRepoPolicy } from ${J(url)}; console.log(JSON.stringify(readRepoPolicy(${arg}, { baseRef: 'HEAD', defaultBranch: 'main' })))`
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: repo, env: gitEnv(), encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr); const out = JSON.parse(r.stdout)
    assert.ok(out.ok === false && /absolute/.test(out.error), `${arg}: ${r.stdout}`)
  }
}))
await test('classification folds case the Unicode way and normalizes, so equivalent spellings stay covered (hunt F8)', () => {
  const policy = policyOf({ policyText: P({ guarded: ['σ/'], protected: ['secret/', 'strasse.md', 'café/'] }) })
  for (const [path, want] of [['ς/report.md', 'guarded'], ['Σ/x', 'guarded'], ['ſecret/k', 'protected'], ['SECRET/k', 'protected'],
    ['straße.md', 'protected'], ['cafe\u0301/x', 'protected'], ['secrets/k', null], ['ς', 'guarded']]) assert.equal(classifyPath(policy, path), want, path)
})
await test("the test fixture's git never writes to the repository an inherited GIT_DIR names (hunt F9)", () => repoFixture(({ repo: outer, git: outerGit, commit: outerCommit }) => {
  const before = outerCommit({ 'a.txt': 'a\n' })
  withEnv({ GIT_DIR: join(outer, '.git'), GIT_WORK_TREE: outer, GIT_INDEX_FILE: join(outer, '.git', 'index') }, () => repoFixture(({ repo, git, commit }) => {
    const sha = commit({ 'b.txt': 'b\n' })
    assert.equal(git('rev-parse', 'HEAD'), sha); assert.notEqual(sha, before, repo)
  }))
  assert.equal(outerGit('rev-parse', 'HEAD'), before, 'outer HEAD unchanged'); assert.equal(outerGit('status', '--porcelain'), '', 'outer index unchanged')
}))
await test('a pin nested deeper than the call stack still reads (hunt F10)', () => {
  const pin = J({ path: 'deep.js', sha256: 'h' }), n = 50_000
  for (const text of ['['.repeat(n) + pin + ']'.repeat(n), '{"a":'.repeat(n) + pin + '}'.repeat(n)]) {
    const prot = policyOf({ policyText: P({ hashPins: [{ manifest: 'm.json', pathField: 'path' }] }), manifestTexts: { 'm.json': text } }).protected
    assert.ok(prot.includes('deep.js'))
  }
})
await test('only a regular-file blob is read: a symlink, a directory or an oversized file at a read path fails closed (hunt F11)', () => {
  const pins = P({ hashPins: [{ manifest: 'pins.json', pathField: 'path' }] })
  for (const [label, setup] of [
    ['autobuild.json symlink with JSON link text', repo => symlinkSync('{"frozen":[]}', join(repo, 'autobuild.json'))],
    ['policy symlink', repo => { mkdirSync(join(repo, '.pandastack')); symlinkSync(P({}), join(repo, POLICY)) }],
    ['manifest symlink', repo => { mkdirSync(join(repo, '.pandastack')); writeFileSync(join(repo, POLICY), pins); symlinkSync('[]', join(repo, 'pins.json')) }],
    ['autobuild.json directory', repo => { mkdirSync(join(repo, 'autobuild.json')); writeFileSync(join(repo, 'autobuild.json', 'x'), '{}') }],
    ['.pandastack symlink (the policy must not read as absent, which gives the defaults)', repo => { mkdirSync(join(repo, 'real')); writeFileSync(join(repo, 'real', 'merge-policy.json'), P({ autoMerge: false })); symlinkSync('real', join(repo, '.pandastack')) }],
    ['manifest under a symlinked directory', repo => { mkdirSync(join(repo, '.pandastack')); writeFileSync(join(repo, POLICY), P({ hashPins: [{ manifest: 'spec/pins.json', pathField: 'path' }] })); mkdirSync(join(repo, 'real')); writeFileSync(join(repo, 'real', 'pins.json'), J([{ path: 'a.js', sha256: 'h' }])); symlinkSync('real', join(repo, 'spec')) }],
    ['policy over 16 MiB', repo => { mkdirSync(join(repo, '.pandastack')); writeFileSync(join(repo, POLICY), P({}) + ' '.repeat(16 * 1024 * 1024)) }],
  ]) repoFixture(({ repo, commit }) => {
    setup(repo); const base = commit({})
    refuse(label, () => readRepoPolicy(repo, { baseRef: base, defaultBranch: 'main' }))
  })
})
await test('an entry git would read as a glob, escape or magic pathspec is refused, never compared literally (hunt F12)', () => {
  const pin = path => ({ policyText: P({ hashPins: [{ manifest: 'm.json', pathField: 'path' }] }), manifestTexts: { 'm.json': J([{ path, sha256: 'h' }]) } })
  for (const v of ['docs/release-[12].md', 'a]b', 'a\\b', ':(exclude)x', ':x', 'a\u0085b']) for (const [label, o] of [
    ['frozen', { baseAutobuildText: J({ frozen: [v] }) }], ['protected', { policyText: P({ protected: [v] }) }],
    ['guarded', { policyText: P({ guarded: [v] }) }], ['pinned', pin(v)], ['stateDir', { headAutobuildText: J({ stateDir: v }) }],
  ]) refuse(`${label} ${J(v)}`, () => build(o))
  assert.ok(policyOf({ baseAutobuildText: J({ frozen: ['a:b', 'a-b_c.d'] }) }).protected.includes('a:b'), 'a colon inside a path is fine')
})
await test('an invisible, bidi or non-space whitespace character, or an edge space, in any configured path is refused (P3 hunt F9 family)', () => {
  for (const v of ['re\u202eport.js', 'a\u2066b', 'a\u200bb', '\ufeffa', 'a\u00a0b', 'a\u3000b', 'a\tb', 'a\u2028b', 'a\ue000b', ' a', 'a ', 'dir/ ']) for (const [label, o] of [
    ['frozen', { baseAutobuildText: J({ frozen: [v] }) }], ['protected', { policyText: P({ protected: [v] }) }], ['guarded', { policyText: P({ guarded: [v] }) }],
  ]) refuse(`${label} ${J(v)}`, () => build(o))
  assert.ok(policyOf({ policyText: P({ protected: ['my docs/', 'é.md'] }) }).protected.includes('my docs/'), 'an inner space and a visible non-ASCII letter are fine')
})
await test('inherited pathspec switches and user or system git config never change the read (hunt F13)', () => repoFixture(({ repo, commit }) => {
  const base = commit({ 'README.md': 'r\n' })
  const broken = join(repo, '.git', 'broken.gitconfig'); writeFileSync(broken, '[[[ not git config\n')
  for (const vars of [{ GIT_GLOB_PATHSPECS: '1' }, { GIT_NOGLOB_PATHSPECS: '1' }, { GIT_ICASE_PATHSPECS: '1' }, { GIT_CONFIG_GLOBAL: broken }, { GIT_CONFIG_SYSTEM: broken }]) {
    withEnv(vars, () => assert.deepEqual(readOk(repo, { baseRef: base, defaultBranch: 'main' }).productionBranches, ['main'], J(vars)))
  }
}))
// Hunt 3 (F7-F13): Unicode, default guard, case-variant tree entries, git diagnostics.
await test('the fold reaches a fixed point, so every case spelling of a protected name is protected (hunt 3 F7)', () => {
  const policy = policyOf({ policyText: P({ protected: ['straße.md', 'STRAẞE/'] }) })
  for (const path of ['STRAẞE.md', 'straße.md', 'STRASSE.md', 'strasse/x', 'straße/x']) assert.equal(classifyPath(policy, path), 'protected', path)
})
await test('the default guard covers every CODEOWNERS location GitHub honours (hunt 3 F8)', () => {
  for (const path of ['CODEOWNERS', '.github/CODEOWNERS', 'docs/CODEOWNERS', 'docs/codeowners', '.github/workflows/ci.yml']) assert.equal(classifyPath(policyOf({}), path), 'guarded', path)
  assert.equal(classifyPath(policyOf({}), 'docs/README.md'), null)
})
await test('a configured path must be NFC and free of default-ignorable code points (hunt 3 F9)', () => {
  for (const v of ['docs\u034f/', 'a\u00adb', 'cafe\u0301/', 'a\u180eb', 'a\u115fb']) for (const [label, o] of [
    ['protected', { policyText: P({ protected: [v] }) }], ['frozen', { baseAutobuildText: J({ frozen: [v] }) }],
  ]) refuse(`${label} ${J(v)}`, () => build(o))
  assert.equal(classifyPath(policyOf({ policyText: P({ protected: ['café/'] }) }), 'cafe\u0301/x'), 'protected', 'a changed path is folded, never refused')
})
await test('git runs in the C locale and is classified by exit status; safeGit never throws (hunt 3 F10, F12, F13)', () => repoFixture(({ repo, commit }) => {
  assert.equal(withEnv({ LANG: 'de_DE.UTF-8', LC_ALL: 'de_DE.UTF-8' }, gitEnv).LC_ALL, 'C')
  for (const [r, label] of [[safeGit('/tmp/a\u0000b', ['status']), 'NUL in repo'], [safeGit(repo, ['rev-parse', 'a\u0000b']), 'NUL in an argument']]) assert.equal(r.ok, false, label)
  commit({ 'README.md': 'r\n' })
  const gone = join(repo, 'no-such-dir')
  const r = readRepoPolicy(gone, { baseRef: 'HEAD', defaultBranch: 'main' })
  assert.equal(r.ok, false); assert.doesNotMatch(r.error, /is not a commit/, 'a repo git cannot open is not reported as a bad ref'); assert.match(r.error, /cannot resolve baseRef/)
}))
await test('a read path with a case or Unicode variant sibling in the tree fails closed (hunt 3 F11)', () => {
  // Tree entries a case-insensitive checkout cannot hold side by side, made with update-index.
  const variant = (entries, read) => repoFixture(({ repo, git, commit }) => {
    commit({ 'seed.txt': 's\n' })
    for (const [name, text] of entries) { writeFileSync(join(repo, 'blob.tmp'), text); git('update-index', '--add', '--cacheinfo', `100644,${git('hash-object', '-w', 'blob.tmp')},${name}`) }
    git('commit', '-qm', 'variants')
    return read(repo)
  })
  for (const [label, entries] of [
    ['only Autobuild.json', [['Autobuild.json', J({ frozen: ['docs/'] })]]],
    ['autobuild.json and AUTOBUILD.JSON', [['autobuild.json', '{}'], ['AUTOBUILD.JSON', J({ frozen: ['docs/'] })]]],
    ['.PandaStack/merge-policy.json', [['.PandaStack/merge-policy.json', P({ autoMerge: false })]]],
  ]) variant(entries, repo => refuse(label, () => readRepoPolicy(repo, { baseRef: 'HEAD', defaultBranch: 'main' })))
})
await test('a missing policy blob or tree object is a failure, not an absent policy (AC14)', () => {
  for (const object of [POLICY, '.pandastack']) repoFixture(({ repo, git, commit }) => {
    const base = commit({ [POLICY]: P({ autoMerge: false }) })
    const sha = git('rev-parse', `${base}:${object}`)
    rmSync(join(repo, '.git', 'objects', sha.slice(0, 2), sha.slice(2)))
    refuse(`missing ${object} object`, () => readRepoPolicy(repo, { baseRef: base, defaultBranch: 'main' }))
  })
})
await test('the policy is read from the pinned tree at the work-tree root; a subdirectory or the git dir is refused (P2 hunt 4 F1)', () => repoFixture(({ repo, commit }) => {
  commit({ [POLICY]: P({ autoMerge: false }), 'src/a.js': 'a\n', 'src/deep/b.js': 'b\n' })
  assert.equal(readOk(repo, { baseRef: 'HEAD', defaultBranch: 'main' }).autoMerge, false, 'read from the root')
  for (const dir of [join(repo, 'src'), join(repo, 'src', 'deep'), join(repo, '.git')]) {
    const r = readRepoPolicy(dir, { baseRef: 'HEAD', defaultBranch: 'main' })
    assert.equal(r.ok, false, `${dir} must be refused, not read as ${JSON.stringify(r.policy?.autoMerge)}`)
    assert.match(r.error, /root of a git work tree/, dir)
  }
}))
await test('the merge guard itself, code and instructions, is guarded by default and cannot be planned (P5c)', () => {
  const policy = policyOf({ policyText: P({ protected: ['graphs/release/agents/merger.md'] }) })
  for (const path of ['graphs/release/agents/merger.md', 'graphs/release/skills/release-pr/SKILL.md', 'graphs/hunt/agents/skeptic.md',
    'graphs/hunt/skills/bughunt/SKILL.md', 'graphs/hunt/skills/bughunt/gate.mjs', 'graphs/hunt/workflows/bughunt-flow.js',
    'core/skills/findings/SKILL.md', 'install.sh', 'settings.json', 'GRAPHS/Release/agents/merger.md']) assert.equal(classifyPath(policy, path), 'guarded', path)
  for (const path of ['graphs/dev/agents/planner.md', 'graphs/huntress/a.md', 'core/skills/verify/SKILL.md', 'docs/install.sh.md']) assert.equal(classifyPath(policy, path), null, path)
})
