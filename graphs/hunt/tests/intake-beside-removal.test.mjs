// intake-beside-removal.test.mjs - two sessions in one repository change Git's list of checkouts at once. Git names each registration by the
// first free of `tree`, `tree1`, ... and a removal deletes it last, by the name it read at its start, so nobody else may free that name before.
// The real intake.mjs, checkouts.mjs and land.mjs, each in its own process, and the real git in a throwaway repository.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import { readLedger, saveRun, writeLedger } from '../../../core/skills/findings/findings.mjs'
import { sweepHunts } from '../skills/bughunt/checkouts.mjs'
import { analysisTree } from '../skills/bughunt/intake.mjs'
import { beginRemoval, closeHunt, openHunts } from '../skills/bughunt/open-hunts.mjs'

const SKILL = fileURLToPath(new URL('../skills/bughunt/', import.meta.url))
const HOLD_MS = 10_000 // how long a removal stands still at most; nothing waits for it, so the other one ends well before
const executable = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text, { mode: 0o755 }) }

// A git for PATH that holds `git worktree remove` in the middle of its work. Git looks up the admin folder of the checkout, runs
// `git status` in it, deletes its files in the order the file system lists them, and deletes the admin folder. The `git status` it runs is
// the real one; after it, `.git` is deleted as the first of the files, if `begun`, and git goes on when the server at `port` closes the connection.
function heldGit(root, tree, port, begun) {
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  const bin = join(root, 'bin'), inner = join(root, 'inner'), [q, node] = [real, process.execPath].map(path => `'${path}'`)
  executable(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" worktree remove "*) GIT_EXEC_PATH='${inner}'; export GIT_EXEC_PATH;; esac\nexec ${q} "$@"\n`)
  writeFileSync(join(root, 'hold.mjs'), `import { rmSync } from 'node:fs'\nimport { connect } from 'node:net'\n${begun ? `rmSync(${JSON.stringify(join(tree, '.git'))})\n` : ''}connect(${port}, '127.0.0.1').resume()\n`)
  executable(join(inner, 'git'), `#!/bin/sh\nunset GIT_EXEC_PATH\n${q} "$@" || exit\ncd /\nexec ${node} '${join(root, 'hold.mjs')}'\n`)
  return bin
}
async function fixture(work) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'beside-removal-')), repo = join(root, 'repo'), sockets = [], server = createServer(socket => sockets.push(socket)), runs = []
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()
  const start = (args, env = {}) => {
    const child = spawn(process.execPath, args, { env: { ...process.env, PANDASTACK_CLEAN_HUNT_TREE: '1', ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    const run = { out: '', status: null }; runs.push(run)
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', text => { run.out += text })
    run.ended = once(child, 'close').then(([status]) => { run.status = status; return run })
    return run
  }
  const intake = name => start([join(SKILL, 'intake.mjs'), repo, '--branch', name, '--base', 'main'])
  const stateOf = run => dirname(run.out.split('\n').find(line => line.endsWith('/intake.json')) ?? join(root, 'none', 'intake.json'))
  const remove = (state, env) => start([join(SKILL, 'checkouts.mjs'), state], env)
  // A hunt of that branch that is over and saved.
  const hunt = async name => {
    const run = await intake(name).ended; assert.equal(run.status, 0, run.out)
    const state = stateOf(run), doc = JSON.parse(readFileSync(join(state, 'intake.json'), 'utf8')), ledger = join(state, 'ledger.json'), result = { status: 'done', findings: [], startedAt: doc.at }
    writeFileSync(join(state, 'result.json'), JSON.stringify(result)); writeLedger(ledger, saveRun(readLedger(ledger, doc.key), doc, result, new Date().toISOString()))
    return state
  }
  // Starts the removal of a hunt's checkout and returns once git stands still in the middle of it. goOn(of) lets it go on when `of` has ended.
  const held = async (state, begun) => {
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    const reached = once(server, 'connection'), run = remove(state, { PATH: heldGit(root, join(state, 'tree'), server.address().port, begun) + delimiter + process.env.PATH })
    const connection = await Promise.race([reached.then(([socket]) => socket), run.ended.then(() => null)]); assert.ok(connection, `the removal did not get to git: ${run.out}`)
    return { run, goOn: async of => {
      let timer; await Promise.race([of.ended, new Promise(resolve => { timer = setTimeout(resolve, HOLD_MS) })]); clearTimeout(timer)
      connection.end(); await Promise.all([run.ended, of.ended])
    } }
  }
  const headOf = folder => { const r = spawnSync('git', ['-C', folder, 'rev-parse', 'HEAD'], { encoding: 'utf8' }); return r.stdout.trim() || r.stderr.trim() }
  try {
    mkdirSync(repo); git('init', '-qb', 'main'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'f@example.invalid')
    writeFileSync(join(repo, 'index.mjs'), 'export const a = 1\n'); git('add', '.'); git('commit', '-qm', 'base')
    for (const name of ['one', 'two', 'three', 'four', 'five', 'six']) { git('switch', '-qc', name, 'main'); writeFileSync(join(repo, 'index.mjs'), `export const a = '${name}'\n`); git('commit', '-qam', name) }
    git('switch', '-q', 'main')
    return await work({ root, repo, git, start, intake, stateOf, remove, hunt, held, headOf })
  } finally { for (const socket of sockets) socket.destroy(); server.close(); await Promise.all(runs.map(run => run.ended)); rmSync(root, { recursive: true, force: true }) }
}

await test('an intake keeps its new checkout while the checkout of another branch is being removed', () => fixture(async f => {
  const one = await f.hunt('one'), removal = await f.held(one, true), second = f.intake('two')
  await removal.goOn(second)
  assert.match(removal.run.out, /removed the hunt's checkout/); assert.equal(existsSync(join(one, 'tree')), false)
  assert.deepEqual([second.status, f.headOf(join(f.stateOf(second), 'tree'))], [0, f.git('rev-parse', 'two')], second.out)
}))
await test('so does the landing of a repair hunt, with its checkout and its fix worktree', () => fixture(async f => {
  const removal = await f.held(await f.hunt('one'), true)
  const landing = f.start(['--input-type=module', '-e', `import { prepareHunt } from ${JSON.stringify(join(SKILL, 'land.mjs'))}; console.log(JSON.stringify(prepareHunt(${JSON.stringify({ repo: f.repo, target: 'two', base: 'main', stamp: 's' })})))`])
  await removal.goOn(landing)
  const { stateDir, fixDir } = JSON.parse(landing.out.trim().split('\n').pop()), head = f.git('rev-parse', 'two')
  assert.deepEqual([f.headOf(join(stateDir, 'tree')), f.headOf(fixDir)], [head, head], landing.out)
}))
await test('a second removal of one checkout leaves it to the first, whose end then takes nothing from a new checkout', () => fixture(async f => {
  const one = await f.hunt('one'), removal = await f.held(one, false), again = await f.remove(one).ended
  assert.equal(again.out, `note: kept the hunt's checkout ${join(one, 'tree')}: being-removed\n`)
  const second = f.intake('two'); await removal.goOn(second)
  assert.match(removal.run.out, /removed the hunt's checkout/)
  assert.equal(f.headOf(join(f.stateOf(second), 'tree')), f.git('rev-parse', 'two'), second.out)
}))
await test('removals and intakes of different branches, all at once, leave each checkout as its own hunt needs it', () => fixture(async f => {
  const over = []; for (const name of ['one', 'two', 'three']) over.push(await f.hunt(name))
  const removals = over.map(state => f.remove(state)), intakes = ['four', 'five', 'six'].map(name => [name, f.intake(name)])
  await Promise.all([...removals, ...intakes.map(([, run]) => run)].map(run => run.ended))
  // One that saw a registration half made kept its checkout; the next time it goes.
  for (const state of over) if (existsSync(join(state, 'tree'))) await f.remove(state).ended
  assert.deepEqual(over.map(state => existsSync(join(state, 'tree'))), [false, false, false], removals.map(run => run.out).join(''))
  for (const [name, run] of intakes) assert.equal(f.headOf(join(f.stateOf(run), 'tree')), f.git('rev-parse', name), run.out)
  assert.equal(f.git('worktree', 'list').split('\n').length, 4, 'the repository and the three new ones')
}))

await test('the registration of a hunt\'s checkout that was deleted goes by its own path; the one of a hunt that is open and a person\'s own stay', () => fixture(async f => {
  const [one, two, three] = [await f.hunt('one'), await f.hunt('two'), await f.hunt('three')], mine = join(f.root, 'mine')
  f.git('worktree', 'add', '-q', '-b', 'repair', join(two, 'fix'), 'two'); f.git('worktree', 'add', '-q', '--detach', mine, 'main')
  rmSync(one, { recursive: true }); rmSync(join(two, 'fix'), { recursive: true }); rmSync(join(three, 'tree'), { recursive: true }); rmSync(mine, { recursive: true })
  for (const at of openHunts(two)) closeHunt(two, at)
  const paths = () => f.git('worktree', 'list', '--porcelain').split('\n').filter(line => line.startsWith('worktree ')).map(line => line.slice(9))
  const sweep = async options => { const log = []; await sweepHunts(dirname(one), null, { log: line => log.push(line), ...options }); return log }
  const before = paths(); await sweep({ stopped: () => true }); assert.deepEqual(paths(), before, 'a stop')
  let time = Date.now(); await sweep({ now: () => (time += 21_000) }); assert.deepEqual(paths(), before, 'no time is left')
  const ends = [one, two].map(state => beginRemoval(join(f.repo, '.git'), basename(state))); await sweep(); assert.deepEqual(paths(), before, 'a removal at work'); for (const end of ends) end()
  assert.deepEqual(await sweep(), [])
  assert.deepEqual(paths(), before.filter(path => ![join(one, 'tree'), join(two, 'fix')].includes(path)))
  f.git('branch', '-D', 'repair')
  // The next hunt of a branch replaces its own.
  assert.equal(f.headOf(join(f.stateOf(await f.intake('three').ended), 'tree')), f.git('rev-parse', 'three'))
}))
await test('the commands of the skill make a fix worktree that was deleted, and refuse one that is there', () => fixture(async f => {
  const state = await f.hunt('one'), fix = join(state, 'fix'), head = f.git('rev-parse', 'one')
  const commands = readFileSync(join(SKILL, 'SKILL.md'), 'utf8').split('\n').filter(line => /^git -C "\$REPO" worktree add /.test(line)); assert.equal(commands.length, 2, commands.join('\n'))
  for (const command of commands) {
    const make = () => spawnSync('bash', ['-c', command], { env: { ...process.env, REPO: f.repo, D: state, KEY: basename(state), HEAD_SHA: head }, encoding: 'utf8' })
    const clear = () => { rmSync(fix, { recursive: true }); spawnSync('git', ['-C', f.repo, 'branch', '-D', `bughunt/${basename(state)}`]) }
    f.git('worktree', 'add', '-f', '-q', '--detach', fix, 'one'); clear()
    const made = make(); assert.deepEqual([made.status, f.headOf(fix)], [0, head], command + made.stderr); assert.notEqual(make().status, 0, command)
    const again = await f.intake('one').ended; assert.deepEqual([again.status, f.headOf(fix)], [0, head], 'an intake does not touch it'); clear()
  }
}))
await test('an intake of the branch whose checkout is being removed is refused, also when its fix worktree is there', () => fixture(async f => {
  const one = await f.hunt('one'); f.git('worktree', 'add', '-q', '-b', 'repair', join(one, 'fix'), 'one')
  const removal = await f.held(one, false), again = f.intake('one'); await removal.goOn(again)
  assert.equal(again.status, 1, again.out); assert.match(again.out, /^INTAKE: FAIL the checkout of an earlier hunt of this branch is being removed/m)
  const next = await f.intake('one').ended; assert.equal(f.headOf(join(f.stateOf(next), 'tree')), f.git('rev-parse', 'one'), next.out)
}))
await test('a damaged checkout that has to go stays while another removal of it is at work, and is made again after it', () => fixture(async f => {
  const one = await f.hunt('one'), tree = join(one, 'tree'), head = f.git('rev-parse', 'one'), end = beginRemoval(join(f.repo, '.git'), basename(one))
  rmSync(join(tree, 'index.mjs')); writeFileSync(join(f.git('-C', tree, 'rev-parse', '--absolute-git-dir'), 'index.lock'), '')
  assert.throws(() => analysisTree(f.repo, one, head), /is being removed/); assert.ok(existsSync(tree)); end()
  analysisTree(f.repo, one, head); assert.deepEqual([f.headOf(tree), existsSync(join(tree, 'index.mjs'))], [head, true])
}))
await test('beside another removal a repair hunt does not start, and landing lands but leaves its fix worktree to the next one', () => fixture(async f => {
  const { landHunt, prepareHunt } = await import('../skills/bughunt/land.mjs'), prepare = stamp => prepareHunt({ repo: f.repo, target: 'one', base: 'main', stamp }), prep = prepare('a')
  writeFileSync(join(prep.fixDir, 'index.mjs'), 'export const a = 2\n'); f.git('-C', prep.fixDir, 'commit', '-qam', 'bughunt: fix F1'); const fixed = f.git('rev-parse', prep.branch)
  const end = beginRemoval(join(f.repo, '.git'), basename(prep.stateDir)), refused = prepare('b'); assert.equal(refused.error, 'intake'); assert.match(refused.detail, /is being removed/)
  const said = [], { log } = console; console.log = line => said.push(line); let landed
  try { landed = await landHunt({ repo: f.repo, integration: 'one', prep, frozen: [], verifyCommand: "echo 'VERIFY: PASS'", ledger: { findings: [{ fix_status: 'verified', fix_artifact: { commit: fixed } }] } }) } finally { console.log = log }
  assert.deepEqual([landed, f.git('rev-parse', 'one'), existsSync(prep.fixDir)], [{ commits: 1 }, fixed, true], said.join('\n')); assert.ok(said.some(line => line.startsWith(`note: kept the fix worktree ${prep.fixDir}: `)), said.join('\n'))
  end(); const next = prepare('c'); assert.equal(f.headOf(next.fixDir), fixed, JSON.stringify(next))
}))
await test('a landing whose fix worktree was deleted, or emptied, starts over', () => fixture(async f => {
  const { prepareHunt } = await import('../skills/bughunt/land.mjs'), prepare = stamp => prepareHunt({ repo: f.repo, target: 'one', base: 'main', stamp })
  rmSync(prepare('a').fixDir, { recursive: true }); const again = prepare('b')
  assert.equal(again.error, undefined, JSON.stringify(again)); assert.equal(f.headOf(again.fixDir), f.git('rev-parse', 'one'))
  for (const name of ['.git', 'index.mjs']) rmSync(join(again.fixDir, name))
  const third = prepare('c'); assert.equal(third.error, undefined, JSON.stringify(third)); assert.equal(f.headOf(third.fixDir), f.git('rev-parse', 'one'))
}))
await test('no file of this repository lets Git drop the registrations of all checkouts that are gone', () => {
  const files = execFileSync('git', ['-C', REPO, 'ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(file => file && !/^(docs|changelogs)\/|^retro\.md$/.test(file) && lstatSync(join(REPO, file), { throwIfNoEntry: false })?.isFile())
  assert.ok(files.includes('graphs/hunt/skills/bughunt/intake.mjs'))
  const all = /worktree['"`,\s]+prune/
  for (const sample of ["git(repo, ['worktree', 'prune'])", 'git -C "$REPO" worktree prune', 'worktree", "prune']) assert.match(sample, all)
  assert.deepEqual(files.filter(file => all.test(readFileSync(join(REPO, file), 'utf8'))), ['graphs/hunt/tests/intake-beside-removal.test.mjs'], 'it frees the name of a checkout that is being removed; drop your own by its path')
})
