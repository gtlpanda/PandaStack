// repo-policy.test.mjs - merge-policy builder, path classifier, base-ref git reader. Runs under node --test and the workflow harness.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test as nodeTest } from 'node:test'
import { pathToFileURL } from 'node:url'
import { test as workflowTest } from '../../../scripts/workflow-harness.mjs'
import { buildPolicy, classifyPath, readRepoPolicy } from '../skills/bughunt/repo-policy.mjs'

const test = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url ? nodeTest : workflowTest
const J = JSON.stringify
const P = o => J({ version: 1, ...o })
const BASE = { policyText: null, baseAutobuildText: null, headAutobuildText: null, manifestTexts: {}, defaultBranch: 'main' }
const GUARDED = ['.github/', '.pandastack/', 'CODEOWNERS', '.claude/', '.codex/', '.githooks/', '.husky/']
const PROTECTED = ['CLAUDE.md', 'AGENTS.md', 'autobuild.json']
const DEFAULTS = { autoMerge: true, productionBranches: ['main'], requiredChecks: [], mergeMethod: null, carryOver: true, guarded: GUARDED, protected: PROTECTED }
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
  const policyText = P({ autoMerge: false, productionBranches: ['main', 'release'], requiredChecks: ['test'], protected: ['docs/', 'infra'], guarded: ['deploy/'], hashPins: [], mergeMethod: 'squash', carryOver: false })
  assert.deepEqual(policyOf({ policyText }), { autoMerge: false, productionBranches: ['main', 'release'], requiredChecks: ['test'], mergeMethod: 'squash', carryOver: false, guarded: [...GUARDED, 'deploy/'], protected: [...PROTECTED, 'docs/', 'infra'] })
  assert.equal(policyOf({ policyText: P({ mergeMethod: null }) }).mergeMethod, null)
})
await test('invalid policy text and mistyped inputs fail closed (AC3)', () => {
  const pins = hashPins => ({ policyText: P({ hashPins }), manifestTexts: { 'm.json': '{}' } })
  assert.equal(build(pins([{ manifest: 'm.json', pathField: 'path' }])).ok, true, 'a well-formed pin with this manifest passes')
  const rows = [
    ['empty file', { policyText: '' }], ['bad JSON', { policyText: '{' }], ['null root', { policyText: 'null' }],
    ['number root', { policyText: '0' }], ['array root', { policyText: '[]' }], ['no version', { policyText: '{}' }],
    ['version 2', { policyText: J({ version: 2 }) }], ['string version', { policyText: J({ version: '1' }) }],
    ['unknown key', { policyText: P({ extra: 1 }) }], ['string autoMerge', { policyText: P({ autoMerge: 'yes' }) }],
    ...[[1], null, 0, {}, [['main']]].map(v => [`productionBranches ${J(v)}`, { policyText: P({ productionBranches: v }) }]),
    ['requiredChecks [2]', { policyText: P({ requiredChecks: [2] }) }],
    ...[['../x'], ['a/../b'], ['/etc'], [''], ['./x'], ['.'], ['a//b'], ['src/*.js'], ['a?b']].map(v => [`protected ${J(v)}`, { policyText: P({ protected: v }) }]),
    ['guarded [null]', { policyText: P({ guarded: [null] }) }], ['guarded ["./ops"]', { policyText: P({ guarded: ['./ops'] }) }],
    ['manifest ./m.json', { policyText: P({ hashPins: [{ manifest: './m.json', pathField: 'path' }] }), manifestTexts: { './m.json': '{}' } }],
    ['hashPin without pathField', pins([{ manifest: 'm.json' }])],
    ['hashPin with an extra key', pins([{ manifest: 'm.json', pathField: 'path', extra: 1 }])],
    ['mergeMethod rebase', { policyText: P({ mergeMethod: 'rebase' }) }], ['string carryOver', { policyText: P({ carryOver: 'no' }) }],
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
  const files = [{ path: 'a.js', sha256: 'h' }, { path: 'b.js' }, { deep: [{ inner: { path: 'c.js', sha256: 'h' } }] }, { path: 5, sha256: 'h' }, { path: 'd.js', sha256: 1 }]
  const prot = policyOf({ policyText: P({ hashPins: [{ manifest: 'pins/m.json', pathField: 'path' }] }), manifestTexts: { 'pins/m.json': J({ files }) } }).protected
  for (const p of ['a.js', 'c.js', 'pins/m.json']) assert.ok(prot.includes(p), `${p} is pinned`)
  for (const p of ['b.js', 'd.js', 5]) assert.ok(!prot.includes(p), `${p} is not pinned`)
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
  assert.ok(line('evidence.mjs')); assert.equal(line('repo-policy.mjs'), line('evidence.mjs'))
})

const ENV = { ...process.env, GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' }
const POLICY = '.pandastack/merge-policy.json'
// A temp repo on main. write(files) writes each file (null deletes); commit(files) also commits and returns the SHA. No gc: objects stay loose.
function repoFixture(work) {
  const repo = mkdtempSync(join(realpathSync(tmpdir()), 'repo-policy-'))
  const git = (...args) => { const r = spawnSync('git', args, { cwd: repo, env: ENV, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim() }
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
await test('a missing policy blob or tree object is a failure, not an absent policy (AC14)', () => {
  for (const object of [POLICY, '.pandastack']) repoFixture(({ repo, git, commit }) => {
    const base = commit({ [POLICY]: P({ autoMerge: false }) })
    const sha = git('rev-parse', `${base}:${object}`)
    rmSync(join(repo, '.git', 'objects', sha.slice(0, 2), sha.slice(2)))
    refuse(`missing ${object} object`, () => readRepoPolicy(repo, { baseRef: base, defaultBranch: 'main' }))
  })
})
