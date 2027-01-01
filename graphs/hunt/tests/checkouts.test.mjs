// checkouts.test.mjs - a finished hunt takes the checkout it read away, on every path, and keeps it whenever something could be lost.
// Throwaway repositories, the real intake, and a scripted provider: no model is called.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from '../../../scripts/workflow-harness.mjs'
import { emptyLedger, readLedger, saveRun, writeLedger } from '../../../core/skills/findings/findings.mjs'
import { DEFAULTS, codexModel } from '../../autobuild/tool/lib/config.mjs'
import { cleanAfterHunt, sweepHunts } from '../skills/bughunt/checkouts.mjs'
import { beginRemoval, closeHunt } from '../skills/bughunt/open-hunts.mjs'
import { landHunt, prepareHunt } from '../skills/bughunt/land.mjs'
import { fillLedgerPath } from '../skills/bughunt/lens-providers.mjs'
import { holdsNativeRepoLock, runNativeHunt, withNativeRepoLock } from '../skills/bughunt/native-runner.mjs'

delete process.env.PANDASTACK_CLEAN_HUNT_TREE
const SKILL = fileURLToPath(new URL('../skills/bughunt/', import.meta.url))
const HOUR = 60 * 60 * 1000, later = ms => () => Date.now() + ms
const TOKENS = { logic: 'logic-q4m7', contract: 'contract-r8v2', concurrency: 'concurrency-t3x9', security: 'security-w6h1', errors: 'errors-b5n4', regression: 'regression-k2c8' }

async function fixture(work) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'checkouts-')), repo = join(root, 'repo')
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()
  try {
    mkdirSync(repo); git('init', '-qb', 'main'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'f@example.invalid')
    writeFileSync(join(repo, '.gitignore'), 'ignored\n'); writeFileSync(join(repo, 'index.mjs'), 'export const a = 1\n'); git('add', '.'); git('commit', '-qm', 'base')
    const branch = name => { git('switch', '-qc', name, 'main'); writeFileSync(join(repo, 'index.mjs'), `export const a = '${name}'\n`); git('commit', '-qam', name); git('switch', '-q', 'main') }
    for (const name of ['one', 'two', 'three']) branch(name)
    const command = (script, args, env = {}) => spawnSync(process.execPath, [join(SKILL, script), ...args], { encoding: 'utf8', env: { ...process.env, ...env } })
    const intake = (name, env, ...args) => {
      const run = command('intake.mjs', [repo, '--branch', name, '--base', 'main', ...args], env)
      assert.equal(run.status, 0, run.stdout + run.stderr)
      const state = dirname(run.stdout.split('\n')[0])
      return { state, out: run.stdout, tree: join(state, 'tree'), doc: JSON.parse(readFileSync(join(state, 'intake.json'), 'utf8')) }
    }
    const save = (h, result = {}) => {
      const file = join(h.state, 'ledger.json'), full = { status: 'done', findings: [], startedAt: h.doc.at, ...result }
      writeFileSync(join(h.state, 'result.json'), JSON.stringify(full))
      writeLedger(file, saveRun(readLedger(file, h.doc.key), h.doc, full, new Date().toISOString()))
    }
    const hunt = (name, result) => { const h = intake(name); save(h, result); return h }
    const clean = async (h, options = {}) => { const log = []; await cleanAfterHunt(h.state, { log: line => log.push(line), ...options }); return log }
    return await work({ root, repo, git, intake, save, hunt, clean, command })
  } finally { rmSync(root, { recursive: true, force: true }) }
}
const kept = async (f, h, reason, options) => {
  const log = await f.clean(h, options)
  assert.deepEqual(log, [`note: kept the hunt's checkout ${h.tree}: ${reason}`]); assert.ok(existsSync(h.tree), reason)
}
const gone = async (f, h, options) => {
  const log = await f.clean(h, options)
  assert.deepEqual(log, [`note: removed the hunt's checkout ${h.tree}; its report and ledger stay`]); assert.equal(existsSync(h.tree), false)
}

console.log('== a hunt run by hand')
await test('the last command takes the checkout away, keeps every record, and a new hunt makes it again', () => fixture(async f => {
  const h = f.hunt('one'); writeFileSync(join(h.state, 'report.md'), 'report')
  const records = () => readdirSync(h.state).filter(name => !['tree', 'open-hunts'].includes(name)).map(name => [name, readFileSync(join(h.state, name), 'utf8')]), before = records()
  const run = f.command('checkouts.mjs', [h.state])
  assert.deepEqual([run.status, run.stdout, run.stderr], [0, `note: removed the hunt's checkout ${h.tree}; its report and ledger stay\n`, ''])
  assert.equal(existsSync(h.tree), false); assert.deepEqual(records(), before); assert.doesNotMatch(f.git('worktree', 'list'), /bughunt/)
  assert.deepEqual(await f.clean(h), [], 'a second time there is nothing to say')
  assert.equal(readFileSync(join(f.intake('one').tree, 'index.mjs'), 'utf8'), `export const a = 'one'\n`)
  assert.equal(f.command('checkouts.mjs', []).status, 2)
}))
await test('PANDASTACK_CLEAN_HUNT_TREE=0 turns it off, here and for earlier hunts', () => fixture(async f => {
  const h = f.hunt('one'), env = { PANDASTACK_CLEAN_HUNT_TREE: '0' }
  const run = f.command('checkouts.mjs', [h.state], env)
  assert.deepEqual([run.status, run.stdout, existsSync(h.tree)], [0, '', true])
}))
await test('a hunt that stopped is over too, also after a finished one at an earlier commit', () => fixture(async f => {
  // A clock a little behind the file times, as two readings of it can be, makes no difference to the hunt that just ended.
  await gone(f, f.hunt('one', { status: 'escalate', reason: 'no answer' }), { now: later(-5000) })
  // A decline at the commit before this one.
  await gone(f, f.hunt('two')); await kept(f, f.hunt('two', { status: 'escalate', reason: 'declined', declined: ['impact map'] }), 'declined-step-open')
  f.git('switch', '-q', 'two'); writeFileSync(join(f.repo, 'index.mjs'), 'export const a = 3\n'); f.git('commit', '-qam', 'more'); f.git('switch', '-q', 'main')
  await gone(f, f.hunt('two', { status: 'escalate', reason: 'no answer' }))
}))

console.log('== kept')
await test('anything in the checkout that is not the commit keeps it', () => fixture(async f => {
  const h = f.hunt('one')
  for (const [name, reason] of [['index.mjs', 'checkout-contents-differ-from-head'], ['extra', 'checkout-contents-differ-from-head'], ['ignored', 'checkout-contents-differ-from-head']]) {
    const file = join(h.tree, name), before = existsSync(file) ? readFileSync(file) : null
    writeFileSync(file, 'mine'); await kept(f, h, reason)
    assert.equal(readFileSync(file, 'utf8'), 'mine')
    if (before) writeFileSync(file, before); else rmSync(file)
  }
  await gone(f, h)
}))
await test('a hunt that is not over keeps it: nothing saved, or a newer intake than the last save', () => fixture(async f => {
  await kept(f, f.intake('one'), 'hunt-not-over')
  f.hunt('two'); await kept(f, f.intake('two'), 'hunt-not-over')
}))
await test('a hunt that is saved but has not ended keeps it from the others for an hour: it still runs its tests again', () => fixture(async f => {
  f.hunt('one'); const h = f.hunt('one')
  await kept(f, h, 'another-hunt-open'); await kept(f, h, 'another-hunt-open', { now: later(50 * 60 * 1000) }); await gone(f, h, { now: later(HOUR) })
}))
await test('a hunt that begins during the proof keeps it', () => fixture(async f => {
  const h = f.hunt('one'), at = new Date(Date.now() + HOUR).toISOString()
  // It asks for the hour before the proof, after it, and once more right before the removal.
  let asked = 0
  const now = () => { if (++asked === 3) writeFileSync(join(h.state, 'intake.json'), JSON.stringify({ ...h.doc, at })); return Date.now() }
  await kept(f, h, 'hunt-not-over', { now }); assert.equal(asked >= 3, true)
}))
await test('a commit that only the branch of its own fixes holds keeps it', () => fixture(async f => {
  const h = f.hunt('one'); f.git('branch', `bughunt/${h.doc.key}`, 'one'); f.git('branch', '-D', 'one')
  await kept(f, h, 'unverified-local-history')
  f.git('tag', 'held', h.doc.target.head); await gone(f, h)
}))
await test('a lock another process holds keeps it; the lock this process holds does not', () => fixture(async f => {
  const h = f.hunt('one'), lock = join(f.repo, '.git/native-hunt.lock')
  mkdirSync(lock); await kept(f, h, 'hunt-lock'); rmSync(lock, { recursive: true })
  await withNativeRepoLock(f.repo, async () => { assert.equal(holdsNativeRepoLock(f.repo), true); await gone(f, h) })
  assert.deepEqual(readdirSync(join(f.repo, '.git/hunt-cleanup')), [], 'no removal is still announced')
  assert.equal(holdsNativeRepoLock(f.repo), false)
}))

console.log('== steps left to another provider')
const OPEN = { coverage: [{ lens: 'logic', status: 'covered', areas: 1, note: '' }, { lens: 'security', status: 'not_covered', areas: 0, note: '', declinedBy: 'codex' }],
  routing: { lenses: ['logic', 'security'], reasons: {} }, declined: ['hunt: security'] }
await test('an open fill keeps it for a day, and the saved fill lets it go', () => fixture(async f => {
  const h = f.hunt('one', OPEN), { HOME, CLAUDE_CONFIG_DIR } = process.env
  // Also where /bughunt is not installed for the other provider, as on a new machine: who takes the step may have it somewhere else.
  try { process.env.HOME = f.root; delete process.env.CLAUDE_CONFIG_DIR; await kept(f, h, 'fill-open') }
  finally { process.env.HOME = HOME; if (CLAUDE_CONFIG_DIR !== undefined) process.env.CLAUDE_CONFIG_DIR = CLAUDE_CONFIG_DIR }
  await kept(f, h, 'fill-open'); await kept(f, h, 'fill-open', { now: later(23 * HOUR) })
  const again = f.intake('one', {}, '--base', h.doc.target.mergeBase)
  await kept(f, again, 'hunt-not-over')
  const file = fillLedgerPath(h.state, h.doc.target.head, 'claude'); mkdirSync(dirname(file), { recursive: true })
  writeLedger(file, saveRun(emptyLedger(h.doc.key), again.doc, { status: 'done', findings: [], startedAt: again.doc.at, coverage: [{ lens: 'security', status: 'covered', provider: 'claude', areas: 1, note: '' }],
    fill: { lenses: ['security'], provider: 'claude' } }, new Date().toISOString()))
  writeFileSync(join(dirname(file), 'result.json'), JSON.stringify({ status: 'done', startedAt: again.doc.at }))
  await gone(f, again, { resultIn: dirname(file) })
  // One that stops saves no start time in its ledger, and the next commit's hunt does not see that ledger at all.
  const stopped = f.intake('one', {}, '--base', h.doc.target.mergeBase); writeFileSync(join(dirname(file), 'result.json'), JSON.stringify({ status: 'escalate', startedAt: stopped.doc.at }))
  await f.clean(stopped, { resultIn: dirname(file) }); assert.deepEqual(readdirSync(join(h.state, 'open-hunts')), [])
}))
await test('a fill that ends does not end the hunt beside it, which still runs its tests again, and the other way round', () => fixture(async f => {
  const h = f.hunt('one'), fill = f.intake('one', {}, '--base', h.doc.target.mergeBase), dir = dirname(fillLedgerPath(h.state, h.doc.target.head, 'claude'))
  mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'result.json'), JSON.stringify({ status: 'done', startedAt: fill.doc.at }))
  f.save(h, { startedAt: h.doc.at }); const marks = () => readdirSync(join(h.state, 'open-hunts'))
  assert.match(f.command('checkouts.mjs', [h.state, dir]).stdout, /another-hunt-open/); assert.deepEqual(marks(), [h.doc.at])
  const next = f.intake('one', {}, '--base', h.doc.target.mergeBase); writeFileSync(join(dir, 'result.json'), JSON.stringify({ status: 'done', startedAt: next.doc.at }))
  f.command('checkouts.mjs', [h.state]); assert.deepEqual(marks(), [next.doc.at])
}))
await test('a fill nobody takes, or a declined step that ended the hunt, keeps it for a day only', () => fixture(async f => {
  const open = f.hunt('one', OPEN), ended = f.hunt('two', { status: 'escalate', reason: 'declined', declined: ['impact map'] })
  await kept(f, ended, 'declined-step-open')
  const log = await f.clean(open, { now: later(25 * HOUR) })
  assert.deepEqual(log, [`note: removed the hunt's checkout ${open.tree}; its report and ledger stay`, 'note: removed the checkout of 1 earlier finished hunt(s); their reports stay'])
  assert.deepEqual([existsSync(open.tree), existsSync(ended.tree)], [false, false])
}))

console.log('== what a crash left')
await test('uncommitted work at the intake keeps the checkout until the next intake finds none', () => fixture(async f => {
  f.git('switch', '-q', 'one'); writeFileSync(join(f.repo, 'index.mjs'), 'export const a = 9\n')
  await kept(f, f.hunt('one'), 'intake-identity-mismatch'); f.git('checkout', '-q', '--', 'index.mjs'); await gone(f, f.hunt('one'))
}))
await test('a declined step is open again when a hunt after the finished one is declined too', () => fixture(async f => {
  const declined = { status: 'escalate', reason: 'declined', declined: ['impact map'] }
  await kept(f, f.hunt('one', declined), 'declined-step-open'); await gone(f, f.hunt('one'))
  await kept(f, f.hunt('one', declined), 'declined-step-open')
  await kept(f, f.hunt('one', { status: 'escalate', reason: 'no answer' }), 'declined-step-open') // nobody took the step yet
}))
await test('the next intake takes the finished hunts of other branches, once they are an hour old', () => fixture(f => {
  const old = f.hunt('one'), open = f.intake('two')
  assert.doesNotMatch(f.intake('three').out, /note: removed/); assert.ok(existsSync(old.tree))
  const clock = join(f.root, 'clock.mjs'); writeFileSync(clock, `const now = Date.now; Date.now = () => now() + ${2 * HOUR}\n`)
  const ahead = { NODE_OPTIONS: `--import=${pathToFileURL(clock)}` }
  mkdirSync(join(f.repo, '.git/native-hunt.lock')); assert.doesNotMatch(f.intake('three', ahead).out, /note:/); rmSync(join(f.repo, '.git/native-hunt.lock'), { recursive: true })
  assert.doesNotMatch(f.intake('three', { ...ahead, PANDASTACK_CLEAN_HUNT_TREE: '0' }).out, /note:/)
  const { out, tree } = f.intake('three', ahead), lines = out.trimEnd().split('\n')
  assert.ok(lines.includes('note: removed the checkout of 1 earlier finished hunt(s); their reports stay'), out)
  assert.match(lines[0], /intake\.json$/); assert.match(lines.at(-1), /^INTAKE: OK /)
  assert.deepEqual([old.tree, open.tree, tree].map(path => existsSync(path)), [false, true, true])
}))
await test('a sweep stops after 20 seconds, starts anywhere, and a hunt it cannot read stops nothing', () => fixture(async f => {
  const hunts = ['one', 'two', 'three'].map(name => f.hunt(name)).sort((a, b) => a.state < b.state ? -1 : 1), all = dirname(hunts[0].state)
  const there = () => hunts.map(h => existsSync(h.tree)), log = [], options = { log: line => log.push(line) }
  const one = 'note: removed the checkout of 1 earlier finished hunt(s); their reports stay'
  await sweepHunts(all, null, { ...options, now: later(2 * HOUR), stopped: () => true }); assert.deepEqual([there(), log], [[true, true, true], []])
  const slow = () => Date.now() + 2 * HOUR + (there().includes(false) ? 21_000 : 0) // the first removal takes all the time there is
  await sweepHunts(all, null, { ...options, now: slow, random: () => 0.99 }); assert.deepEqual([there(), log], [[true, true, false], [one]])
  writeFileSync(join(hunts[0].state, 'intake.json'), '{')
  await sweepHunts(all, hunts[1].doc.key, { ...options, now: later(2 * HOUR), random: () => 0 }); assert.deepEqual([there(), log], [[true, true, false], [one]])
  await sweepHunts(all, null, { ...options, now: later(2 * HOUR), random: () => 0 }); assert.deepEqual([there(), log], [[true, false, false], [one, one]])
  await sweepHunts(join(f.root, 'nowhere'), null, options); assert.match(log.at(-1), /^note: the checkouts of earlier hunts were not looked at: ENOENT/)
}))

console.log('== the tools that run a hunt')
const sample = s => s.type === 'object' ? Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, sample(v)]))
  : s.type === 'array' ? [] : s.enum ? s.enum[0] : s.type === 'string' ? '' : s.type === 'boolean' ? false : 0
const provider = (fail = '') => async (bin, argv, opts) => {
  const label = opts.env.PANDASTACK_HUNT_LABEL
  writeFileSync(`${opts.logFile}.stderr`, '')
  if (bin !== 'scripted-codex') { writeFileSync(opts.logFile, 'RECHECK: PASS\n'); return 0 }
  if (label === fail) { writeFileSync(opts.logFile, JSON.stringify({ type: 'turn.failed', error: { message: 'usage limit reached' } }) + '\n'); return 1 }
  writeFileSync(opts.logFile, JSON.stringify({ type: 'turn.completed', usage: {} }) + '\n')
  const lens = label.replace('hunt: ', ''), result = sample(JSON.parse(readFileSync(argv[argv.indexOf('--output-schema') + 1], 'utf8')))
  if (lens !== label) Object.assign(result, { lens_token: TOKENS[lens], coverage: [{ area: 'a', status: 'clean', note: '' }], findings: [] })
  writeFileSync(argv[argv.indexOf('--output-last-message') + 1], JSON.stringify(result))
  return 0
}
await test('a Codex hunt does it itself, finished or stopped, and a second one on the same intake still runs', () => fixture(async f => {
  const config = { ...structuredClone(DEFAULTS), root: f.repo, codexBin: 'scripted-codex', backend: 'codex', model: codexModel(DEFAULTS.model), subagentModel: codexModel(DEFAULTS.subagentModel), probeModel: codexModel(DEFAULTS.probeModel) }
  const h = f.intake('one')
  for (const [fail, status, code] of [['', 'done', 0], ['impact map', 'escalate', 8], ['', 'done', 0]]) {
    const logs = [], run = await runNativeHunt({ repo: f.repo, tree: h.tree, stateDir: h.state, config, mode: 'discover', processRunner: provider(fail), log: line => logs.push(line), isolationProbe: () => ({ pidns: true }) })
    assert.deepEqual([run.code, run.ledger?.status], [code, status], logs.join('\n'))
    assert.ok(logs.includes(`note: removed the hunt's checkout ${h.tree}; its report and ledger stay`), logs.join('\n')); assert.equal(existsSync(h.tree), false)
    assert.equal(existsSync(join(f.repo, '.git/native-hunt.lock')), false)
  }
}))
const prepared = f => {
  f.git('switch', '-q', 'one'); const prep = prepareHunt({ repo: f.repo, target: 'one', base: 'main', stamp: String(Math.random()).slice(2) })
  assert.ok(prep.stateDir, JSON.stringify(prep))
  return { prep, h: { state: prep.stateDir, tree: join(prep.stateDir, 'tree'), doc: JSON.parse(readFileSync(join(prep.stateDir, 'intake.json'), 'utf8')) } }
}
await test('landing the fixes does it for a Claude hunt, with the lock held as in autobuild or free as in build-app', () => fixture(async f => {
  for (const hold of [work => withNativeRepoLock(f.repo, work), work => work()]) await hold(async () => {
    f.save(prepared(f).h) // An attempt whose session ended and that did not land: the next one archives its ledger.
    const { prep, h } = prepared(f); f.save(h); assert.ok(existsSync(h.tree))
    const landed = await landHunt({ repo: f.repo, integration: 'one', prep, frozen: [], verifyCommand: 'true', ledger: readLedger(join(prep.stateDir, 'ledger.json'), prep.key) })
    assert.deepEqual([landed, existsSync(h.tree), existsSync(prep.fixDir)], [{ commits: 0 }, false, false])
  })
}))
await test('a stop that comes while the fixes land removes nothing more', () => fixture(async f => {
  const prep = prepareHunt({ repo: f.repo, target: 'one', base: 'main', stamp: 's' }), tree = join(prep.stateDir, 'tree'), log = console.log
  f.save({ state: prep.stateDir, doc: JSON.parse(readFileSync(join(prep.stateDir, 'intake.json'), 'utf8')) })
  let asked = 0; console.log = () => {} // the last question of the landing itself is answered with no
  try { await landHunt({ repo: f.repo, integration: 'one', prep, frozen: [], verifyCommand: 'true', ledger: readLedger(join(prep.stateDir, 'ledger.json'), prep.key), stopped: () => !existsSync(prep.fixDir) && ++asked > 0 }) } finally { console.log = log }
  assert.deepEqual([asked > 0, existsSync(prep.fixDir), existsSync(tree)], [true, false, true])
}))
await test('a stop ends the wait for another removal, and leaves the fix worktree and the checkout', () => fixture(async f => {
  const prep = prepareHunt({ repo: f.repo, target: 'one', base: 'main', stamp: 's' }), started = Date.now(), log = console.log; let stop = false
  f.save({ state: prep.stateDir, doc: JSON.parse(readFileSync(join(prep.stateDir, 'intake.json'), 'utf8')) })
  const end = beginRemoval(join(f.repo, '.git'), prep.key), onSignal = () => { stop = true }; process.on('SIGTERM', onSignal)
  const sender = spawn('sh', ['-c', `sleep 2; kill -TERM ${process.pid}`]); console.log = () => {}
  try { assert.deepEqual(await landHunt({ repo: f.repo, integration: 'one', prep, frozen: [], verifyCommand: 'true', ledger: readLedger(join(prep.stateDir, 'ledger.json'), prep.key), stopped: () => stop }), { commits: 0 }) }
  finally { console.log = log; process.off('SIGTERM', onSignal); sender.kill(); end() }
  assert.deepEqual([stop, Date.now() - started < 30_000, existsSync(prep.fixDir), existsSync(join(prep.stateDir, 'tree'))], [true, true, true, true])
}))
await test('a stop that comes while Git lands the fixes lands them, and removes nothing after that', () => fixture(async f => {
  const prep = prepareHunt({ repo: f.repo, target: 'one', base: 'main', stamp: 's' }), bin = join(f.root, 'bin'), { PATH } = process.env, log = console.log, onSignal = () => { stop = true }; let stop = false
  writeFileSync(join(prep.fixDir, 'index.mjs'), 'export const a = 2\n'); f.git('-C', prep.fixDir, 'commit', '-qam', 'bughunt: fix F1'); const fix = f.git('rev-parse', prep.branch)
  mkdirSync(bin); writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" merge -q --ff-only "*) kill -TERM $PPID ;; esac\nexec '${execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()}' "$@"\n`, { mode: 0o755 })
  const ledger = { findings: [{ fix_status: 'verified', fix_artifact: { commit: fix } }] }; process.on('SIGTERM', onSignal); console.log = () => {}
  try { process.env.PATH = `${bin}:${PATH}`; assert.deepEqual(await landHunt({ repo: f.repo, integration: 'one', prep, frozen: [], verifyCommand: "echo 'VERIFY: PASS'", ledger, stopped: () => stop }), { commits: 1 }) }
  finally { process.env.PATH = PATH; console.log = log; process.off('SIGTERM', onSignal) }
  assert.deepEqual([stop, f.git('rev-parse', 'one'), existsSync(prep.fixDir), existsSync(join(prep.stateDir, 'tree'))], [true, fix, true, true])
}))
await test('landing closes the hunt it prepared, or none when it does not know it, and never one beside it that saved after it', () => fixture(async f => {
  f.git('switch', '-q', 'one')
  for (const known of [true, false]) {
    const claude = f.intake('one'); await new Promise(next => setTimeout(next, 5))
    const { prep, h } = prepared(f); f.save(h); closeHunt(h.state, h.doc.at) // as the Codex hunt does at its end
    f.save(claude) // it checks its tests again now; the result file and the last run of the ledger are its own
    if (!known) { delete prep.at; writeFileSync(join(h.state, 'intake.json'), JSON.stringify(claude.doc)) } // build-app reads the intake after a Codex hunt, and it can be another's by then
    await landHunt({ repo: f.repo, integration: 'one', prep, frozen: [], verifyCommand: 'true', ledger: readLedger(join(h.state, 'ledger.json'), prep.key) })
    assert.deepEqual([readdirSync(join(h.state, 'open-hunts')), existsSync(h.tree)], [[claude.doc.at], true], `known: ${known}`)
    closeHunt(h.state, claude.doc.at)
  }
}))
await test('a new attempt closes the earlier attempts, saved or not, and no hunt beside them, whose result may be there already', () => fixture(async f => {
  f.git('switch', '-q', 'one'); const open = h => readdirSync(join(h.state, 'open-hunts')).sort(), pause = () => new Promise(next => setTimeout(next, 5))
  const claude = f.hunt('one'); await pause(); const first = prepared(f).h // claude checks its tests again; the session of the first attempt ends with nothing saved
  assert.deepEqual(open(claude), [claude.doc.at, first.doc.at]); await pause()
  const second = prepared(f).h; f.save(claude); assert.deepEqual(open(claude), [claude.doc.at, second.doc.at]); await pause()
  const third = prepared(f).h; assert.deepEqual(open(claude), [claude.doc.at, third.doc.at])
}))
await test('an attempt that gets no fix worktree is over at once', () => fixture(async f => {
  const { prep, h } = prepared(f); f.save(h); f.git('worktree', 'remove', '--force', prep.fixDir); writeFileSync(prep.fixDir, 'in the way')
  assert.equal(prepareHunt({ repo: f.repo, target: 'one', base: 'main', stamp: 'again' }).error, 'worktree'); assert.deepEqual(readdirSync(join(h.state, 'open-hunts')), [])
}))
await test('folders that a step locked, and a killed hunt left, stop neither the cleanup, nor the sweep, nor the next hunt', () => fixture(async f => {
  const lock = (h, modes = [0o000, 0o444]) => {
    const dirs = ['repro/F1', 'native/run/endpoint/F1/work'].map(name => join(h.state, name)); mkdirSync(join(h.state, 'endpoint-tests'), { recursive: true }); writeFileSync(join(h.state, 'endpoint-tests/F1'), randomUUID())
    for (const [n, dir] of dirs.entries()) { mkdirSync(join(dir, 'files'), { recursive: true }); writeFileSync(join(dir, 'repro.json'), '{}'); chmodSync(dir, modes[n]) }
    return dirs
  }
  const unlock = dirs => { for (const dir of dirs) if (existsSync(dir)) chmodSync(dir, 0o700) } // for the end of this test
  const one = f.hunt('one'), two = f.hunt('two'), locked = [...lock(one), ...lock(two)], before = Date.now()
  try {
    await gone(f, one)
    const log = [], sweep = time => sweepHunts(dirname(two.state), 'none', { log: line => log.push(line), now: () => time })
    await new Promise(next => setTimeout(next, 200)); chmodSync(locked[3], 0o000) // the last change of this hunt, and the only one the next line can see
    await sweep(before + HOUR + 100); assert.ok(existsSync(two.tree), 'locked less than an hour ago: it may be in use')
    const mode = statSync(locked[3]).mode & 0o777; chmodSync(locked[3], 0o311); await sweep(before + 2 * HOUR); assert.ok(existsSync(two.tree), 'a folder nobody can list but anyone can write in hides its changes')
    chmodSync(locked[3], mode); await sweep(Date.now() + 2 * HOUR)
    assert.equal(existsSync(two.tree), false, `swept: ${JSON.stringify(log)}`)
    const next = f.intake('one'); assert.ok(existsSync(next.tree))
    const input = f.command('intake.mjs', ['graph-input', next.state]); assert.equal(input.status, 0, input.stdout + input.stderr)
  } finally { unlock(locked) }
}))
await test('whatever else a killed step left among the records keeps no checkout for good', () => fixture(async f => {
  const hunts = { one: 'i=0; while [ $i -lt 60 ]; do d=$(printf "%0100d" 0); mkdir $d && cd -P $d || exit 1; i=$((i+1)); done', two: 'seq 20000 | xargs touch', three: 'mkfifo pipe && ln -s pipe link && ln -s circle circle && ln -s / root' }
  for (const [name, command] of Object.entries(hunts)) {
    const h = f.hunt(name), work = join(h.state, 'native/run/endpoint/F1/work'); mkdirSync(work, { recursive: true }); hunts[name] = h
    const left = spawnSync('sh', ['-c', command], { cwd: work, encoding: 'utf8' }); assert.equal(left.status, 0, left.stderr)
  }
  await sweepHunts(dirname(hunts.one.state), null, { now: later(2 * HOUR) }); const left = Object.values(hunts).map(h => existsSync(h.tree))
  spawnSync('rm', ['-rf', '--', join(hunts.one.state, 'native')]) // too deep for Node
  assert.deepEqual(left, [false, false, false])
}))
await test('a result file that is cut off stops no later hunt', () => fixture(async f => {
  const { h } = prepared(f); f.save(h); writeFileSync(join(h.state, 'result.json'), '{"startedAt": "20')
  const next = prepared(f).h; f.save(next); await gone(f, next)
  const byHand = f.hunt('two'); writeFileSync(join(byHand.state, 'result.json'), '{"startedAt": "20'); await kept(f, byHand, 'another-hunt-open')
}))
