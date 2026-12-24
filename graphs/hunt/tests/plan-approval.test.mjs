// plan-approval.test.mjs — owner approval records for plans (skills/bughunt/plan-approval.mjs): parser, the content-addressed
// store under <git common dir>/pandastack/plans/, approval, the read API, and the CLI (direct, via a skill symlink, via pandastack).
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, statSync, rmSync, symlinkSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { test } from '../../../scripts/workflow-harness.mjs'
import { parsePlan, requestApproval, approvePlan, readApprovedPlan } from '../skills/bughunt/plan-approval.mjs'
import { GIT_VARS } from '../skills/bughunt/git-env.mjs'

const HERE = dirname(fileURLToPath(import.meta.url)), MOD = join(HERE, '..', 'skills', 'bughunt', 'plan-approval.mjs'), REAL_MOD = realpathSync(MOD)
const PANDA = join(HERE, '..', '..', '..', 'scripts', 'pandastack.mjs'), NOW = new Date('2026-12-24T10:00:00.000Z'), ISO = NOW.toISOString()
// In-process calls inherit process.env through proc.mjs buildEnv, so a hook's GIT_DIR would aim them at this repo.
for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR']) delete process.env[k]
const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }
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
    ['Intro\r\nProtected changes:\r\n- `a/b.js`\r\n-   c/d/  \r\nnot a bullet\n- e.js\n', T('text', ['a/b.js', 'c/d/'])], ['no header here', T('text', [])],
    ['Protected changes:\n\n- a', T('text', [])], ['[1]', T('text', [])], ['null', T('text', [])], ['42', T('text', [])], [Buffer.alloc(1048576, 0x61), T('text', [])],
  ]) assert.deepEqual(parsePlan(input), want, String(input).slice(0, 60))
  for (const s of ['{"protectedChanges":["graphs/hunt/","a/b.js"]}', bullets('`x`')]) assert.deepEqual(parsePlan(Buffer.from(s)), parsePlan(s))
})
await test('parsePlan refuses unsafe entries, bad JSON types and bad inputs, naming the problem and never throwing', () => {
  for (const [input, needle] of [
    ...['/abs', 'a/../b', './a', 'a//b', 'a/*.js', 'a?.js', 'a\\b', 'a\u0001b', '', 'a[bc].js', 'a].js', ':/x', ':(top)x', 'a\u0085b'].map(e => [bullets('ok.js', `${e}  `), JSON.stringify(e)]),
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
  const f = plan('p.md', Buffer.from('café\r\nProtected changes:\r\n- `a/b.js`  \r\n')), h = sha(readFileSync(f)), dir = store(repo)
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
  ok(cli(MOD, 'request', '--plan', f), `Plan ${id} stored (${h})\n`, list, `\nAsk the owner to run: ! node '${REAL_MOD}' approve ${id} --repo '${repo}'\n`)
  ok(cli(MOD, 'request', '--plan', plan('none.md', 'no header')), 'Protected changes: none')
  ok(cli(MOD, 'approve', id), `Approved plan ${id} (${h})\n`, list)
  const again = cli(MOD, 'request', '--plan', f); ok(again, `Plan ${id} is already approved`); assert.ok(!again.stdout.includes('Ask the owner'), again.stdout)
  ok(cli(MOD, 'approve', id), `Plan ${id} was already approved at ${JSON.parse(readFileSync(join(store(repo), `${h}.approved`), 'utf8')).approvedAt} (${h})`)
  symlinkSync(dirname(REAL_MOD), join(root, 'link'))
  const g = plan('g.md', bullets('g.js')), gh = sha(readFileSync(g)), r = cli(join(root, 'link', 'plan-approval.mjs'), 'request', '--plan', g)
  ok(r, `! node '${REAL_MOD}' approve ${gh.slice(0, 6)} --repo '${repo}'\n`); assert.ok(existsSync(join(store(repo), `${gh}.plan`)) && !r.stdout.includes(join(root, 'link')), r.stdout)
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
  for (const k of sh(repo, 'rev-parse', '--local-env-vars').split('\n')) assert.ok(GIT_VARS.includes(k), `git-env.mjs drops ${k}`)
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
