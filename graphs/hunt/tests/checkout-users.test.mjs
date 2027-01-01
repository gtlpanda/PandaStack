// checkout-users.test.mjs - two hunts can share one checkout, and a hunt can start while another one's checkout is being removed. Neither
// loses it, and nothing that is killed in between stops a later hunt. A git that pauses in the middle of the removal stands in for a slow one.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { test } from '../../../scripts/workflow-harness.mjs'
import { readLedger, saveRun, writeLedger } from '../../../core/skills/findings/findings.mjs'
import { DEFAULTS, codexModel } from '../../autobuild/tool/lib/config.mjs'
import { runNativeHunt, withNativeRepoLock } from '../skills/bughunt/native-runner.mjs'

delete process.env.PANDASTACK_CLEAN_HUNT_TREE
const SKILL = fileURLToPath(new URL('../skills/bughunt/', import.meta.url)), DAY = 24 * 60 * 60 * 1000
const until = async (what, wait = 20_000) => { for (const end = Date.now() + wait; !what(); await sleep(10)) if (Date.now() > end) return false; return true }

async function fixture(work) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'checkout-users-')), repo = join(root, 'repo'), bin = join(root, 'bin'), real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  const git = (...args) => execFileSync(real, ['-C', repo, ...args], { encoding: 'utf8' }).trim(), children = []
  const paused = join(root, 'paused'), go = join(root, 'go')
  try {
    mkdirSync(repo); mkdirSync(bin); git('init', '-qb', 'main'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'f@example.invalid')
    writeFileSync(join(repo, 'index.mjs'), 'export const a = 1\n'); git('add', '.'); git('commit', '-qm', 'base')
    for (const name of ['one', 'two']) { git('switch', '-qc', name, 'main'); writeFileSync(join(repo, 'index.mjs'), `export const a = '${name}'\n`); git('commit', '-qam', name) }
    git('switch', '-q', 'main')
    writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase "$*" in *"worktree remove -- "*) : > '${paused}'; while [ ! -e '${go}' ] && [ -d '${root}' ]; do sleep 0.05; done ;; esac\nexec '${real}' "$@"\n`); chmodSync(join(bin, 'git'), 0o755)
    const slow = { ...process.env, PATH: bin + delimiter + process.env.PATH }
    const run = (script, args) => spawnSync(process.execPath, [join(SKILL, script), ...args], { encoding: 'utf8' })
    const start = (script, args, env = process.env) => {
      const child = spawn(process.execPath, [join(SKILL, script), ...args], { env, stdio: ['ignore', 'pipe', 'ignore'] }); children.push(child); child.out = ''
      child.stdout.on('data', text => { child.out += text }); child.end = new Promise(resolve => child.on('exit', resolve)); return child
    }
    const intakeArgs = name => [repo, '--branch', name, '--base', 'main']
    const intake = name => {
      const { status, stdout } = run('intake.mjs', intakeArgs(name)); assert.equal(status, 0, stdout)
      const state = dirname(stdout.split('\n')[0]); return { state, tree: join(state, 'tree'), doc: JSON.parse(readFileSync(join(state, 'intake.json'), 'utf8')) }
    }
    // As the skill does: the result names the intake its hunt began with, and is saved with the intake.json that is there by then.
    const save = (h, result = {}) => {
      const file = join(h.state, 'ledger.json'), doc = JSON.parse(readFileSync(join(h.state, 'intake.json'), 'utf8')), full = { status: 'done', findings: [], startedAt: h.doc.at, ...result }
      writeFileSync(join(h.state, 'result.json'), JSON.stringify(full)); writeLedger(file, saveRun(readLedger(file, doc.key), doc, full, new Date().toISOString()))
    }
    const clean = h => run('checkouts.mjs', [h.state]).stdout.trim().replace(h.tree, 'TREE')
    return await work({ repo, git, intake, intakeArgs, save, clean, start, slow, paused: () => until(() => existsSync(paused)), go: () => writeFileSync(go, ''), again: () => rmSync(paused) })
  } finally { for (const child of children) child.kill('SIGKILL'); rmSync(root, { recursive: true, force: true }) }
}
const KEPT = "note: kept the hunt's checkout TREE: another-hunt-open", REMOVED = "note: removed the hunt's checkout TREE; its report and ledger stay"
const config = repo => ({ ...structuredClone(DEFAULTS), root: repo, codexBin: 'scripted-codex', backend: 'codex', model: codexModel(DEFAULTS.model), subagentModel: codexModel(DEFAULTS.subagentModel), probeModel: codexModel(DEFAULTS.probeModel) })
const failing = (during = () => {}) => async (bin, argv, opts) => { during(); writeFileSync(`${opts.logFile}.stderr`, ''); writeFileSync(opts.logFile, JSON.stringify({ type: 'turn.failed', error: { message: 'usage limit reached' } }) + '\n'); return 1 }

console.log('== two hunts of one branch')
await test('the first to end leaves the checkout to the other, whichever began first, and the last one takes it', () => fixture(f => {
  for (const order of [[0, 1], [1, 0]]) for (const result of [{}, { status: 'escalate', reason: 'no answer' }]) {
    const hunts = [f.intake('one'), f.intake('one')], [first, last] = order.map(i => hunts[i]), name = JSON.stringify([order, result])
    f.save(first, result); assert.equal(f.clean(first), KEPT, name); assert.ok(existsSync(last.tree), name)
    f.save(last, result); assert.equal(f.clean(last), REMOVED, name)
  }
}))
await test('a Codex hunt that ends leaves it to a Claude hunt that began before it', () => fixture(async f => {
  const claude = f.intake('one'), codex = f.intake('one'), logs = []
  const run = await runNativeHunt({ repo: f.repo, tree: codex.tree, stateDir: codex.state, config: config(f.repo), mode: 'discover', processRunner: failing(), log: line => logs.push(line), isolationProbe: () => ({ pidns: true }) })
  assert.equal(run.ledger?.status, 'escalate', logs.join('\n')); assert.ok(existsSync(claude.tree), logs.join('\n')); assert.ok(logs.includes(KEPT.replace('TREE', claude.tree)), logs.join('\n'))
  f.save(claude); assert.equal(f.clean(claude), REMOVED)
}))
await test('a hunt that crashed keeps it from the others for a day', () => fixture(f => {
  f.intake('one'); const h = f.intake('one'), dir = join(h.state, 'open-hunts'), [crashed] = readdirSync(dir).sort()
  f.save(h); assert.equal(f.clean(h), KEPT)
  writeFileSync(join(dir, new Date(Date.now() - DAY - 1000).toISOString()), ''); rmSync(join(dir, crashed))
  assert.equal(f.clean(h), REMOVED)
}))

console.log('== a hunt that starts during the removal')
await test('a new intake waits for it, and has its checkout whole', () => fixture(async f => {
  const h = f.intake('one'); f.save(h)
  const removal = f.start('checkouts.mjs', [h.state], f.slow); assert.ok(await f.paused())
  const intake = f.start('intake.mjs', f.intakeArgs('one')); await Promise.race([intake.end, sleep(1500)])
  f.go(); await Promise.all([removal.end, intake.end])
  assert.match(intake.out, /^INTAKE: OK /m); assert.equal(readFileSync(join(h.tree, 'index.mjs'), 'utf8'), `export const a = 'one'\n`)
}))
await test('a hunt that needs the repository waits for it and is not refused', () => fixture(async f => {
  const h = f.intake('one'); f.save(h)
  const removal = f.start('checkouts.mjs', [h.state], f.slow); assert.ok(await f.paused())
  const order = [], hunt = withNativeRepoLock(f.repo, async () => { order.push('hunt'); assert.equal(existsSync(h.tree), false) })
  hunt.catch(() => {}); await sleep(300); order.push('go'); f.go(); await removal.end
  await hunt; assert.deepEqual(order, ['go', 'hunt'])
}))
await test('killed in the middle, it stops no later hunt and no later removal', () => fixture(async f => {
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    const h = f.intake('one'); f.save(h)
    const removal = f.start('checkouts.mjs', [h.state], f.slow); assert.ok(await f.paused(), signal); removal.kill(signal); await removal.end; f.again()
    assert.equal(await withNativeRepoLock(f.repo, async () => 'taken'), 'taken', signal)
    assert.equal(f.clean(h), REMOVED, signal)
  }
}))

await test('a hunt that was stopped returns at once and removes nothing', () => fixture(async f => {
  const h = f.intake('one'), logs = []; let stopped = false
  const run = await runNativeHunt({ repo: f.repo, tree: h.tree, stateDir: h.state, config: config(f.repo), mode: 'discover', processRunner: failing(() => { stopped = true }), stopped: () => stopped, log: line => logs.push(line), isolationProbe: () => ({ pidns: true }) })
  assert.equal(run.ledger?.status, 'escalate', logs.join('\n')); assert.deepEqual([logs.filter(line => line.startsWith('note:')), existsSync(h.tree)], [[], true])
}))
