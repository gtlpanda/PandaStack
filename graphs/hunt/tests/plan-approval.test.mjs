// plan-approval.test.mjs — owner approval records for plans (skills/bughunt/plan-approval.mjs): parser, the content-addressed
// store under <git common dir>/pandastack/plans/, approval, the read API, and the CLI (direct, via a skill symlink, via pandastack).
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import fs, { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, statSync, rmSync, symlinkSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { test } from '../../../scripts/workflow-harness.mjs'
import { parsePlan, requestApproval, approvePlan, readApprovedPlan } from '../skills/bughunt/plan-approval.mjs'
import { gitEnv } from '../skills/bughunt/git-env.mjs'

const HERE = dirname(fileURLToPath(import.meta.url)), MOD = join(HERE, '..', 'skills', 'bughunt', 'plan-approval.mjs'), REAL_MOD = realpathSync(MOD)
const PANDA = join(HERE, '..', '..', '..', 'scripts', 'pandastack.mjs'), NOW = new Date('2026-12-24T10:00:00.000Z'), ISO = NOW.toISOString()
// The fixture's git and CLI runs get the module's own scrubbed git environment, so an inherited GIT_DIR,
// GIT_INDEX_FILE or config file can never point a fixture commit at the caller's repository.
const ENV = { ...gitEnv(), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
const sh = (cwd, ...args) => { const r = spawnSync('git', args, { cwd, env: ENV, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim() }
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const mode = path => statSync(path).mode & 0o777
const store = repo => join(sh(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'), 'pandastack', 'plans')
const strays = repo => readdirSync(store(repo)).filter(n => !/^[0-9a-f]{64}\.(plan|approved)$/.test(n))
const approvals = repo => readdirSync(store(repo)).filter(n => n.endsWith('.approved'))
const err = fn => { try { fn() } catch (e) { return e } throw new Error('expected a throw') }
const bullets = (...e) => `Protected changes:\n${e.map(x => `- ${x}\n`).join('')}`
async function withRepo(fn) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'plan-approval-'))), repo = join(root, 'repo')
  try {
    mkdirSync(repo); sh(repo, 'init', '-q', '-b', 'main'); writeFileSync(join(repo, 'a.txt'), 'a\n'); sh(repo, 'add', '.'); sh(repo, 'commit', '-qm', 'base')
    const plan = (name, text) => { const f = join(root, name); writeFileSync(f, text); return f }
    const request = (name, text) => requestApproval({ repo, planPath: plan(name, text) })
    const cli = (file, ...args) => spawnSync(process.execPath, [file, ...args], { cwd: repo, env: ENV, encoding: 'utf8' })
    return await fn({ root, repo, plan, request, cli, put: (n, text) => writeFileSync(join(store(repo), n), text) })
  } finally { rmSync(root, { recursive: true, force: true }) }
}

const T = (kind, protectedChanges) => ({ ok: true, kind, protectedChanges })
await test('parsePlan reads JSON and text plans', () => {
  for (const [input, want] of [
    [Buffer.from('{"protectedChanges":["graphs/hunt/","a/b.js"]}'), T('json', ['graphs/hunt/', 'a/b.js'])], ['{"title":"x"}', T('json', [])],
    ['Intro\r\nProtected changes:\r\n- `a/b.js`\r\n- c/d/\r\nnot a bullet\n- e.js\n', T('text', ['a/b.js', 'c/d/'])], ['no header here', T('text', [])],
    ['Protected changes:\n\n- a', T('text', [])], ['[1]', T('text', [])], ['null', T('text', [])], ['42', T('text', [])], [Buffer.alloc(1048576, 0x61), T('text', [])],
  ]) assert.deepEqual(parsePlan(input), want, String(input).slice(0, 60))
  for (const s of ['{"protectedChanges":["graphs/hunt/","a/b.js"]}', bullets('`x`')]) assert.deepEqual(parsePlan(Buffer.from(s)), parsePlan(s))
})
await test('parsePlan refuses unsafe entries, bad JSON types and bad inputs, naming the problem and never throwing', () => {
  for (const [input, needle] of [
    ...['/abs', 'a/../b', './a', 'a//b', 'a/*.js', 'a?.js', 'a\\b', 'a\u0001b', '', 'a[bc].js', 'a].js', ':/x', ':(top)x', 'a\u0085b'].map(e => [bullets('ok.js', e), JSON.stringify(e)]),
    ['{"protectedChanges":["ok.js","/abs"]}', '"/abs"'], ['{"protectedChanges":["a\\ud800b"]}', '\\u'],
    [Buffer.from('Protected changes:\n- caf\xe9.js\n', 'latin1'), 'UTF-8'], ['Protected changes:\n- a\ud800b', 'UTF-8'], ['\ufeff{"protectedChanges":[]}', 'byte-order mark'],
    ['{"protectedChanges":["a.js"],"protectedChanges":["graphs/"]}', 'protectedChanges'], ['{"protectedChanges":["a.js"],"protected\\u0043hanges":["g/"]}', '\\u'], ...['[1]', '"a"', 'null'].map(v => [`{"protectedChanges":${v}}`, 'protectedChanges']),
    ...['', Buffer.alloc(0), Buffer.alloc(1048577, 0x61), '\u00e9'.repeat(524289), 'Protected changes:\n- a\nProtected changes:\n- b', undefined, null, 42, {}].map(v => [v, '']),
  ]) {
    const label = JSON.stringify(input)?.slice(0, 60), r = parsePlan(input)
    assert.equal(r.ok, false, label); assert.ok(typeof r.reason === 'string' && r.reason.length > 0 && r.reason.includes(needle), `${label} -> ${r.reason}`)
  }
})
await test('requestApproval stores the exact bytes once, privately, under the git common dir', () => withRepo(({ repo, plan }) => {
  const f = plan('p.md', Buffer.from('café\r\nProtected changes:\r\n- `a/b.js`\r\n')), h = sha(readFileSync(f)), dir = store(repo)
  assert.deepEqual(requestApproval({ repo, planPath: f }), { sha256: h, shortId: h.slice(0, 6), kind: 'text', protectedChanges: ['a/b.js'], approved: false })
  assert.deepEqual(readFileSync(join(dir, `${h}.plan`)), readFileSync(f)); assert.equal(requestApproval({ repo, planPath: f }).sha256, h)
  assert.deepEqual(readdirSync(dir), [`${h}.plan`]); assert.deepEqual([mode(dirname(dir)), mode(dir), mode(join(dir, `${h}.plan`))], [0o700, 0o700, 0o600])
}))
await test('requestApproval refuses an invalid or missing plan and creates nothing', () => withRepo(({ root, repo, plan }) => {
  const e = err(() => requestApproval({ repo, planPath: plan('bad.md', bullets('/abs')) }))
  assert.equal(e.code, 'INVALID'); assert.ok(e.message.includes(parsePlan(bullets('/abs')).reason), e.message)
  assert.equal(err(() => requestApproval({ repo, planPath: join(root, 'missing.md') })).code, 'ENOENT'); assert.equal(existsSync(dirname(store(repo))), false)
}))
await test('worktrees of one repo share one store', () => withRepo(({ root, repo, request }) => {
  const r = request('p.md', '{"protectedChanges":["x.js"]}'); sh(repo, 'worktree', 'add', '-q', join(root, 'wt'))
  approvePlan({ repo: join(root, 'wt'), id: r.shortId, now: NOW }); assert.equal(readApprovedPlan(repo, r.sha256).ok, true)
}))
await test('approvePlan approves by shortId, by a 10-character prefix and by an uppercased shortId', () => withRepo(({ repo, request }) => {
  [r => r.shortId, r => r.sha256.slice(0, 10), r => r.shortId.toUpperCase()].forEach((form, i) => {
    const r = request(`p${i}.md`, bullets(`f${i}.js`)), rec = join(store(repo), `${r.sha256}.approved`)
    if (i === 2) assert.notEqual(form(r), r.shortId, 'fixture: the uppercased shortId must differ')
    assert.deepEqual(approvePlan({ repo, id: form(r), now: NOW }), { sha256: r.sha256, shortId: r.shortId, protectedChanges: [`f${i}.js`], approvedAt: ISO, alreadyApproved: false })
    assert.deepEqual(JSON.parse(readFileSync(rec, 'utf8')), { sha256: r.sha256, approvedAt: ISO }); assert.equal(mode(rec), 0o600)
  })
  assert.deepEqual(strays(repo), [])
}))
await test('approvePlan refuses malformed ids (USAGE) and ids that match no plan (NOT_FOUND)', () => withRepo(({ repo, request, put }) => {
  for (const id of ['abc12', 'a'.repeat(65), 'zzzzzz', '', 123]) assert.equal(err(() => approvePlan({ repo, id, now: NOW })).code, 'USAGE', String(id))
  assert.equal(err(() => approvePlan({ repo, id: 'abcdef', now: NOW })).code, 'NOT_FOUND'); assert.equal(existsSync(dirname(store(repo))), false)
  const miss = request('p.md', 'x').sha256[0] === '0' ? '111111' : '000000', pad = '0'.repeat(58)
  for (const n of [`${miss}.plan`, `${miss}${pad}.approved`, `${miss}${pad}.plan.tmp`]) put(n, 'x')
  assert.equal(err(() => approvePlan({ repo, id: miss, now: NOW })).code, 'NOT_FOUND'); assert.deepEqual(approvals(repo), [`${miss}${pad}.approved`])
}))
await test('approvePlan refuses an ambiguous prefix with both full hashes; a longer prefix resolves it', () => withRepo(({ repo, request, put }) => {
  const real = request('p.md', bullets('a.js')).sha256, decoy = real.slice(0, 6) + (real[6] === '0' ? '1' : '0') + '0'.repeat(57)
  put(`${decoy}.plan`, 'decoy')
  const e = err(() => approvePlan({ repo, id: real.slice(0, 6), now: NOW }))
  assert.equal(e.code, 'AMBIGUOUS'); assert.deepEqual(e.candidates, [real, decoy].sort()); assert.ok(e.message.includes(real) && e.message.includes(decoy), e.message)
  assert.deepEqual(approvals(repo), []); assert.equal(approvePlan({ repo, id: real.slice(0, 10), now: NOW }).sha256, real)
}))
await test('approvePlan refuses stored bytes that were edited (CORRUPT) or do not parse (INVALID)', () => withRepo(({ repo, request, put }) => {
  const r = request('p.md', bullets('a.js')), bad = 'Protected changes:\n- /abs'
  put(`${r.sha256}.plan`, bullets('other.js')); put(`${sha(bad)}.plan`, bad)
  assert.equal(err(() => approvePlan({ repo, id: r.sha256, now: NOW })).code, 'CORRUPT')
  assert.equal(err(() => approvePlan({ repo, id: sha(bad), now: NOW })).code, 'INVALID'); assert.deepEqual(approvals(repo), [])
}))
await test('approvePlan keeps the first record, and refuses a bad pre-existing record without touching it', () => withRepo(({ repo, plan, request, put }) => {
  const f = plan('p.md', bullets('a.js')), r = requestApproval({ repo, planPath: f }), first = approvePlan({ repo, id: r.shortId, now: NOW })
  const rec = join(store(repo), `${r.sha256}.approved`), before = readFileSync(rec)
  assert.deepEqual(approvePlan({ repo, id: r.shortId, now: new Date('2027-01-01T00:00:00.000Z') }), { ...first, alreadyApproved: true })
  assert.deepEqual(readFileSync(rec), before); assert.deepEqual(requestApproval({ repo, planPath: f }), { ...r, approved: true })
  for (const [i, text] of ['garbage', 'null', JSON.stringify({ sha256: 'f'.repeat(64), approvedAt: ISO })].entries()) {
    const q = request(`q${i}.md`, bullets(`q${i}.js`)); put(`${q.sha256}.approved`, text)
    assert.equal(err(() => approvePlan({ repo, id: q.sha256, now: NOW })).code, 'CORRUPT', text)
    assert.equal(readFileSync(join(store(repo), `${q.sha256}.approved`), 'utf8'), text)
  }
  assert.deepEqual(strays(repo), [])
}))
await test('readApprovedPlan returns the approved scope, and fails closed with a reason otherwise', () => withRepo(({ root, repo, request, put }) => {
  const fresh = join(root, 'fresh'), plain = join(root, 'plain'), none = 'e'.repeat(64); mkdirSync(fresh); sh(fresh, 'init', '-q'); mkdirSync(plain)
  const mk = (name, approve = true) => { const r = request(`${name}.md`, bullets(name)); if (approve) approvePlan({ repo, id: r.sha256, now: NOW }); return r }
  const ok = mk('ok.js'), edited = mk('edited.js'), requested = mk('requested.js', false), other = mk('other.js'), badAt = mk('badat.js')
  assert.deepEqual(readApprovedPlan(repo, ok.sha256), { ok: true, sha256: ok.sha256, protectedChanges: ['ok.js'], approvedAt: ISO })
  put(`${edited.sha256}.plan`, bullets('edited2.js')); put(`${other.sha256}.approved`, JSON.stringify({ sha256: ok.sha256, approvedAt: ISO }))
  put(`${badAt.sha256}.approved`, JSON.stringify({ sha256: badAt.sha256, approvedAt: 5 }))
  for (const [r, s, why] of [[repo, none, 'no plan'], [fresh, none, 'no store'], [repo, edited.sha256, 'edited'], [repo, requested.sha256, 'unapproved'],
    [repo, other.sha256, 'other sha'], [repo, 'xyz', 'bad sha'], [plain, ok.sha256, 'not a repo'], [repo, badAt.sha256, 'approvedAt'],
    [repo, ok.sha256.toUpperCase(), 'uppercase'], [repo, undefined, 'sha undefined'], [undefined, ok.sha256, 'repo undefined']]) {
    let got; try { got = readApprovedPlan(r, s) } catch (e) { assert.fail(`${why}: threw ${e.message}`) }
    assert.equal(got.ok, false, why); assert.ok(typeof got.reason === 'string' && got.reason.length > 0, why)
  }
  assert.equal(existsSync(dirname(store(fresh))), false)
}))
await test('CLI request and approve print the plan and the owner hint, also through an installed-skill symlink', () => withRepo(({ root, repo, plan, cli }) => {
  const list = bullets('a/b.js', 'c/'), f = plan('p.md', list), h = sha(readFileSync(f)), id = h.slice(0, 6), ok = (r, ...want) => {
    assert.equal(r.status, 0, r.stderr); for (const w of want) assert.ok(r.stdout.includes(w), `${JSON.stringify(w)} not in:\n${r.stdout}`)
  }
  ok(cli(MOD, 'request', '--plan', f), `Plan ${id} stored (${h})\n`, list, `\nAsk the owner to run: ! node '${REAL_MOD}' approve ${h} --repo '${repo}'\n`)
  ok(cli(MOD, 'request', '--plan', plan('none.md', 'no header')), 'Protected changes: none')
  ok(cli(MOD, 'approve', id), `Approved plan ${id} (${h})\n`, list)
  const again = cli(MOD, 'request', '--plan', f); ok(again, `Plan ${id} is already approved`); assert.ok(!again.stdout.includes('Ask the owner'), again.stdout)
  ok(cli(MOD, 'approve', id), `Plan ${id} was already approved at ${JSON.parse(readFileSync(join(store(repo), `${h}.approved`), 'utf8')).approvedAt} (${h})`)
  symlinkSync(dirname(REAL_MOD), join(root, 'link'))
  const g = plan('g.md', bullets('g.js')), gh = sha(readFileSync(g)), r = cli(join(root, 'link', 'plan-approval.mjs'), 'request', '--plan', g)
  ok(r, `! node '${REAL_MOD}' approve ${gh} --repo '${repo}'\n`); assert.ok(existsSync(join(store(repo), `${gh}.plan`)) && !r.stdout.includes(join(root, 'link')), r.stdout)
}))
await test('CLI exits 1 on usage errors and 2 on refusals, with one prefixed stderr line', () => withRepo(({ root, repo, plan, cli }) => {
  const f = plan('p.md', bullets('a.js')), bad = plan('bad.md', bullets('/abs')); mkdirSync(join(root, 'plain'))
  for (const [want, args] of [[1, []], [1, ['approve', 'abc']], [1, ['frobnicate']], [1, ['request']], [1, ['request', '--plan']], [1, ['request', '--plan', f, '--repo', repo, '--repo', repo]],
    [1, ['approve']], [1, ['approve', 'abcdef', '--nope']], [1, ['approve', 'abcdef', '--repo', '']], [1, ['request', '--plan', '']], [2, ['approve', 'abcdef']], [2, ['request', '--plan', bad]], [2, ['request', '--plan', join(root, 'missing.md')]],
    [2, ['request', '--plan', f, '--repo', join(root, 'plain')]]]) {
    const r = cli(MOD, ...args)
    assert.equal(r.status, want, `${args.join(' ')}: ${r.stderr}`); assert.match(r.stderr, /^plan-approval: \S[^\n]*\n?$/, args.join(' '))
    if (args[0] === 'approve' && want === 1) assert.ok(!r.stderr.includes('request'), `approve usage names only approve: ${r.stderr}`)
  }
  // Importing the module never runs or breaks on an argv[1] that is not a file (finding 5).
  const imp = spawnSync(process.execPath, ['--input-type=module', '-e', `import(${JSON.stringify(pathToFileURL(MOD).href)}).then(m => process.stdout.write(typeof m.parsePlan))`, 'not-a-file'], { cwd: repo, env: ENV, encoding: 'utf8' })
  assert.equal(imp.status, 0, imp.stderr); assert.equal(imp.stdout, 'function')
}))
await test('git env variables never redirect the store, and the printed hint works from another directory with spaces (findings 1, 2)', () => withRepo(({ root, repo, plan, request }) => {
  const other = join(root, 'other repo'); mkdirSync(other); sh(other, 'init', '-q'); const otherGit = join(other, '.git')
  const r = request('p.md', bullets('a.js')); approvePlan({ repo, id: r.shortId, now: NOW })
  const vars = { GIT_DIR: join(repo, '.git'), GIT_COMMON_DIR: join(repo, '.git'), GIT_WORK_TREE: repo }
  Object.assign(process.env, vars)
  try {
    assert.equal(readApprovedPlan(other, r.sha256).ok, false, 'another repo sees no approval of this one')
    assert.equal(requestApproval({ repo: other, planPath: plan('o.md', bullets('o.js')) }).approved, false)
  } finally { for (const k of Object.keys(vars)) delete process.env[k] }
  assert.ok(readdirSync(join(otherGit, 'pandastack', 'plans')).some(n => n.endsWith('.plan')), 'stored under the named repo')
  const out = spawnSync(process.execPath, [MOD, 'request', '--plan', plan('q.md', bullets('q.js')), '--repo', other], { cwd: root, env: { ...ENV, ...vars }, encoding: 'utf8' })
  assert.equal(out.status, 0, out.stderr)
  const hint = out.stdout.match(/^Ask the owner to run: ! (.+)$/m)?.[1]; assert.ok(hint, out.stdout)
  const ran = spawnSync('/bin/sh', ['-c', hint], { cwd: tmpdir(), env: ENV, encoding: 'utf8' }); assert.equal(ran.status, 0, ran.stderr)
  assert.equal(readdirSync(join(otherGit, 'pandastack', 'plans')).filter(n => n.endsWith('.approved')).length, 1)
}))
await test('a relative repo is refused even from inside a repo, and inherited git config or pathspec settings never break the store (P2 hunt 2 family: F7, F13)', () => withRepo(({ root, repo, plan }) => {
  const url = JSON.stringify(pathToFileURL(MOD).href), p = plan('rel.md', bullets('r.js'))
  for (const arg of ["''", "'.'", "'repo'"]) {
    const code = `import(${url}).then(m => { try { m.requestApproval({ repo: ${arg}, planPath: ${JSON.stringify(p)} }); console.log('stored') } catch (e) { console.log(e.code) } })`
    const out = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: arg === "'repo'" ? root : repo, env: ENV, encoding: 'utf8' })
    assert.equal(out.stdout.trim(), 'NOT_A_REPO', `${arg}: ${out.stdout}${out.stderr}`)
  }
  assert.equal(existsSync(store(repo)), false, 'nothing was stored')
  const broken = join(root, 'broken.gitconfig'); writeFileSync(broken, '[[[ not git config\n')
  for (const vars of [{ GIT_CONFIG_GLOBAL: broken }, { GIT_CONFIG_SYSTEM: broken }, { GIT_GLOB_PATHSPECS: '1' }, { GIT_ICASE_PATHSPECS: '1' }]) {
    const out = spawnSync(process.execPath, [MOD, 'request', '--plan', p, '--repo', repo], { cwd: root, env: { ...ENV, ...vars }, encoding: 'utf8' })
    assert.equal(out.status, 0, `${JSON.stringify(vars)}: ${out.stderr}`)
  }
}))
// P3 hunt F1-F9 (report: "P3 hunt ... invariants"): one test per invariant.
await test('what the owner sees is exactly what is approved: no trimming, no invisible or bidi character (P3 hunt F6, F9; P2 hunt 3 F9)', () => {
  for (const [input, needle] of [
    ['Protected changes:\n- report.js\f\n', 'report.js'], ['Protected changes:\n- a.js \n', 'a.js '], ['Protected changes:\n-  a.js\n', ' a.js'],
    ['Protected changes:\n- `a.js` \n', '`a.js` '], ['Protected changes:\n- re\u202eport.js\n', 're'], ['Protected changes:\n- a\u200bb\n', 'a'],
    ['Protected changes:\n- a\u00a0b\n', 'a'], ['Protected changes:\n- a\tb\n', 'a'], ['{"protectedChanges":["re\u202eport.js"]}', 're'], ['{"protectedChanges":["a.js "]}', 'a.js '],
    // P2 hunt 3 (shared repo-path.mjs rule): a decomposed accent, and default-ignorable characters, are refused.
    ['Protected changes:\n- cafe\u0301.md\n', 'cafe'], ['{"protectedChanges":["cafe\u0301.md"]}', 'cafe'], ['Protected changes:\n- a\u034fb\n', 'a'],
    ['Protected changes:\n- a\u00adb\n', 'a'], ['Protected changes:\n- a\u115fb\n', 'a'],
  ]) { const r = parsePlan(input); assert.equal(r.ok, false, JSON.stringify(input)); assert.ok(r.reason.includes(needle), r.reason) }
  assert.deepEqual(parsePlan('Protected changes:\r\n- my docs/\r\n- `é.md`\r\n').protectedChanges, ['my docs/', 'é.md'], 'CRLF, an inner space and a visible letter are kept')
})
await test('JSON plans refuse a duplicate key in any object, judged structurally (P3 hunt F1)', () => {
  assert.deepEqual(parsePlan('{"protectedChanges":["protectedChanges"]}'), T('json', ['protectedChanges']), 'a value named protectedChanges is a path')
  assert.deepEqual(parsePlan('{"note":"\\"protectedChanges\\":[]","protectedChanges":["a.js"]}'), T('json', ['a.js']))
  for (const text of ['{"protectedChanges":["a.js"],"protectedChanges":["g/"]}', '{"protectedChanges":[],"meta":{"x":1,"x":2}}', '{"a\\/b":1,"a/b":2,"protectedChanges":[]}',
    '{"protectedChanges" : ["a.js"], "protectedChanges":[]}', '{"list":[{"k":1},{"k":2,"k":3}],"protectedChanges":[]}'])
    assert.equal(parsePlan(text).ok, false, text)
  assert.equal(parsePlan('{"list":[{"k":1},{"k":2}],"protectedChanges":[]}').ok, true, 'the same key in sibling objects is fine')
})
await test('the store is the git common dir byte for byte, and --repo is resolved physically (P3 hunt F2, F3)', () => withRepo(({ root, plan }) => {
  const meta = join(root, 'metadata '), spaced = join(root, 'spaced'); sh(root, 'init', '-q', '--separate-git-dir', meta, spaced)
  requestApproval({ repo: spaced, planPath: plan('s.md', bullets('s.js')) })
  assert.ok(existsSync(join(meta, 'pandastack', 'plans')), 'stored under "metadata "'); assert.equal(existsSync(join(root, 'metadata')), false, 'not under a trimmed sibling')
  for (const d of ['local/repo', 'remote/repo', 'remote/nested']) { mkdirSync(join(root, d), { recursive: true }); if (d.endsWith('repo')) sh(join(root, d), 'init', '-q') }
  symlinkSync(join(root, 'remote', 'nested'), join(root, 'local', 'link'))
  const out = spawnSync(process.execPath, [MOD, 'request', '--plan', plan('l.md', bullets('l.js')), '--repo', `${join(root, 'local', 'link')}/../repo`], { cwd: root, env: ENV, encoding: 'utf8' })
  assert.equal(out.status, 0, out.stderr)
  assert.ok(existsSync(join(root, 'remote', 'repo', '.git', 'pandastack', 'plans')), 'the repo the path reaches on disk'); assert.equal(existsSync(join(root, 'local', 'repo', '.git', 'pandastack')), false)
  assert.ok(out.stdout.includes(`--repo '${join(root, 'remote', 'repo')}'`), out.stdout)
}))
await test('the printed command names the full sha256, so a later plan with the same prefix cannot break it (P3 hunt F4)', () => withRepo(({ repo, plan, cli, put }) => {
  const f = plan('p.md', bullets('a.js')), out = cli(MOD, 'request', '--plan', f); assert.equal(out.status, 0, out.stderr)
  const h = sha(readFileSync(f)), hint = out.stdout.match(/^Ask the owner to run: ! (.+)$/m)?.[1]; assert.ok(hint?.includes(` approve ${h} `), out.stdout)
  put(`${h.slice(0, 6)}${'0'.repeat(58)}.plan`, 'another plan with the same prefix')
  const ran = spawnSync('/bin/sh', ['-c', hint], { cwd: repo, env: ENV, encoding: 'utf8' }); assert.equal(ran.status, 0, ran.stderr)
  assert.equal(readApprovedPlan(repo, h).ok, true)
}))
await test('importing either CLI module never runs it, even with a positional argument that links to it (P3 hunt F5)', () => withRepo(({ root }) => {
  for (const file of [MOD, PANDA]) {
    const link = join(root, `link-${file.endsWith('pandastack.mjs') ? 'panda' : 'plan'}`); symlinkSync(file, link)
    const out = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(file).href)}); console.log('imported')`, link], { cwd: root, env: ENV, encoding: 'utf8' })
    assert.equal(out.status, 0, out.stderr); assert.equal(out.stdout, 'imported\n'); assert.equal(out.stderr, '', `${file} wrote ${out.stderr}`)
  }
}))
await test('a published record stays a success when its temp file cannot be removed (P3 hunt F7)', () => withRepo(({ repo, request }) => {
  const r = request('p.md', bullets('a.js')), realRm = fs.rmSync
  fs.rmSync = (p, o) => { if (String(p).includes('.tmp-')) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' }); return realRm(p, o) }
  syncBuiltinESMExports()
  let got; try { got = approvePlan({ repo, id: r.sha256, now: NOW }) } finally { fs.rmSync = realRm; syncBuiltinESMExports() }
  assert.equal(got.alreadyApproved, false); assert.match(got.warning, /EIO/); assert.equal(readApprovedPlan(repo, r.sha256).ok, true)
}))
await test('a plan that is not a regular file, or is over the limit, is refused without reading it whole (P3 hunt F8)', () => withRepo(({ root, repo, plan }) => {
  const fifo = join(root, 'fifo'); spawnSync('mkfifo', [fifo])
  const out = spawnSync(process.execPath, [MOD, 'request', '--plan', fifo, '--repo', repo], { cwd: root, env: ENV, encoding: 'utf8', timeout: 5000 })
  assert.equal(out.status, 2, `a FIFO is refused at once (signal ${out.signal}): ${out.stderr}`); assert.match(out.stderr, /regular file/)
  const big = plan('big.md', ''); fs.truncateSync(big, 3 * 1024 * 1024 * 1024) // sparse: 3 GiB that reading whole would fail on
  assert.match(err(() => requestApproval({ repo, planPath: big })).message, /over 1048576 bytes/)
}))
await test('a FIFO or other non-file in the store never hangs a read: every read is regular-file-only and capped (P3 hunt F8 family)', () => withRepo(({ root, repo, request }) => {
  const r = request('p.md', bullets('a.js')), fifo = name => { rmSync(join(store(repo), name), { force: true }); spawnSync('mkfifo', [join(store(repo), name)]) }
  const inChild = code => spawnSync(process.execPath, ['--input-type=module', '-e', `const m = await import(${JSON.stringify(pathToFileURL(MOD).href)}); ${code}`], { cwd: root, env: ENV, encoding: 'utf8', timeout: 5000 })
  const call = expr => { const out = inChild(`try { console.log(JSON.stringify(${expr})) } catch (e) { console.log(JSON.stringify({ code: e.code })) }`); assert.equal(out.status, 0, `${expr} hung or crashed (signal ${out.signal}): ${out.stderr}`); return JSON.parse(out.stdout) }
  const args = JSON.stringify({ repo, id: r.sha256 }), readArgs = `${JSON.stringify(repo)}, ${JSON.stringify(r.sha256)}`
  fifo(`${r.sha256}.approved`)
  assert.equal(call(`m.readApprovedPlan(${readArgs})`).ok, false, 'a FIFO record is not an approval')
  assert.equal(call(`m.approvePlan(${args})`).code, 'CORRUPT', 'approve refuses a FIFO record')
  fifo(`${r.sha256}.plan`)
  assert.equal(call(`m.readApprovedPlan(${readArgs})`).ok, false, 'a FIFO plan is not a plan')
  assert.equal(call(`m.approvePlan(${args})`).code, 'CORRUPT', 'approve refuses a FIFO plan')
  assert.equal(call(`m.requestApproval(${JSON.stringify({ repo, planPath: join(root, 'p.md') })})`).code, 'CORRUPT', 'request refuses a FIFO in place of its stored plan')
}))
await test('pandastack approve delegates to the plan CLI; pandastack request stays the doctor usage error', () => withRepo(({ root, repo, plan, request }) => {
  const panda = (...args) => spawnSync(process.execPath, [PANDA, ...args], { cwd: root, env: ENV, encoding: 'utf8' })
  const r = request('p.md', bullets('a.js')), g = plan('g.md', bullets('g.js'))
  symlinkSync(PANDA, join(root, 'pandastack'))
  let out = spawnSync(process.execPath, [join(root, 'pandastack'), 'approve', r.shortId, '--repo', repo], { cwd: root, env: ENV, encoding: 'utf8' })
  assert.equal(out.status, 0, out.stderr); assert.ok(existsSync(join(store(repo), `${r.sha256}.approved`)), 'a symlinked pandastack bin runs')
  out = panda('approve', r.shortId, '--repo', repo); assert.equal(out.status, 0, out.stderr); assert.match(out.stdout, /already approved/)
  out = panda('request', '--plan', g, '--repo', repo); assert.equal(out.status, 1)
  assert.equal(out.stderr.trim(), 'Usage: pandastack doctor --repo PATH [--backend claude|codex] [--model MODEL] [--json]')
  assert.equal(existsSync(join(store(repo), `${sha(readFileSync(g))}.plan`)), false)
}))
