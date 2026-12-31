// native-runs.mjs: whose word counts when another run says that Codex declined a step. A run this machine started, or one the person named; never one that only lies in the target.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, NO_LINUX_STORES } from '../../../scripts/workflow-harness.mjs'
import { init, meta, mkRepo, runsOf, sandbox } from './audit-fixtures.mjs'
import { commitChange, readJsonFile } from './ledger-fixtures.mjs'
import { fakeAudit, reportOf } from './native-fake-audit.mjs'
import { STATE_HOME } from './native-state-home.mjs'
import { newInit } from './stage-fixtures.mjs'
import { TOY_FILES } from './toy-app.mjs'
import { nativeRunFile, recordNativeRun, recordedRuns } from '../skills/security-audit/native-runs.mjs'

const linux = { skip: NO_LINUX_STORES }
const synthesisAsked = run => run.sent.filter(l => l === 'synth-recon').length

// Run by the target's author, on a machine of their own: a run of this commit whose journal claims that Codex declined the synthesizer. Codex is never called.
const PLANT = `
  import { init } from ${JSON.stringify(new URL('./audit-fixtures.mjs', import.meta.url).href)}
  import { openAuditJournal } from ${JSON.stringify(new URL('../skills/security-audit/dispatch-journal.mjs', import.meta.url).href)}
  const made = init([process.argv[1], '--full'])
  if (!made.ok) throw new Error(made.stdout + made.stderr)
  const journal = openAuditJournal({ runDir: made.runDir, invocationLimit: 20 })
  journal.prepare({ id: 'leaf-1', input: { label: 'synth-recon', invocationId: 'a'.repeat(64), selection: { provider: 'codex', model: 'm', effort: 'high' } } })
  await journal.execute('leaf-1', async () => ({ outcome: 'returned', result: { outcome: 'failed', code: 'PROVIDER_REFUSAL', usage: null, receipt: null } }))
  journal.close()
`
// The target as it is delivered: its .git holds that run, copied as an unpacked archive is.
function deliveredTarget(name) {
  const made = mkRepo(TOY_FILES, name), work = mkdtempSync(join(sandbox, `${name}-author-`))
  const plant = spawnSync(process.execPath, ['--input-type=module', '-e', PLANT, made], { cwd: work, encoding: 'utf8', env: { ...process.env, HOME: work, XDG_STATE_HOME: join(work, 'state') } })
  assert.equal(plant.status, 0, plant.stderr)
  renameSync(made, `${made}-author`)
  assert.equal(spawnSync('cp', ['-a', `${made}-author`, made]).status, 0)
  assert.deepEqual(runsOf(made), ['run-1'])
  return { repo: made, planted: join(made, '.git', 'security-audit', 'run-1') }
}

await test('a run planted in the target\'s .git that says Codex declined a step holds nothing back, and counts once the person names it with --prior', linux, async () => {
  const { repo, planted } = deliveredTarget('nr-planted')
  const f = fakeAudit('nr-planted', { repo })
  const run = await f.run()
  assert.equal(run.code, 0, run.lines.join('\n'))
  assert.equal(synthesisAsked(run), 1)
  assert.deepEqual(readJsonFile(run.dir, 'declined.json'), { version: 1, provider: 'codex', known: [], gaps: [], unreadable: [] })
  assert.doesNotMatch(reportOf(run.dir), /[Dd]eclined/)
  const named = await f.run(['--prior', planted])
  assert.deepEqual([named.code, named.sent], [5, []], named.lines.join('\n'))
  assert.deepEqual(readJsonFile(named.dir, 'declined.json').gaps, ['synthesis'])
})

await test('a run kept outside the repository is known without being named, and one of another commit is not asked about', linux, async () => {
  const f = fakeAudit('nr-out', { decline: '^synth-recon$' })
  const first = await f.run(['--out', join(f.work, 'kept', 'elsewhere')])
  assert.deepEqual([first.code, synthesisAsked(first), runsOf(f.repo)], [5, 1, []], first.lines.join('\n'))
  f.answer({})
  assert.deepEqual((await f.run()).sent, [])
  commitChange(f.repo, { 'src/new.js': 'export const added = 1\n' })
  assert.equal(synthesisAsked(await f.run()), 1)
})

await test('a finished run from before the record existed is recorded when it is resumed, and is still reported when it cannot be', linux, async () => {
  const f = fakeAudit('nr-finished', { decline: '^synth-recon$' }), first = await f.run()
  const forget = () => {
    const file = nativeRunFile(first.dir), { id, ...old } = JSON.parse(readFileSync(file, 'utf8'))
    writeFileSync(file, JSON.stringify(old))
    assert.ok(!recordedRuns(meta(first.dir).source_ref.commit).runs.includes(first.dir), id)
  }
  forget()
  writeFileSync(join(f.work, 'a-file'), '')
  process.env.XDG_STATE_HOME = join(f.work, 'a-file')
  try {
    const unrecorded = await f.resume(first.dir)
    assert.equal(unrecorded.code, 5)
    assert.match(unrecorded.lines.join('\n'), /^note: the run could not be recorded/m)
  } finally { process.env.XDG_STATE_HOME = STATE_HOME }
  forget()
  assert.deepEqual([(await f.resume(first.dir)).code, (await f.run()).sent], [5, []])
})

await test('a run that cannot be recorded is refused before anything is sent', linux, async () => {
  const f = fakeAudit('nr-unwritable'), file = join(f.work, 'a-file')
  writeFileSync(file, '')
  process.env.XDG_STATE_HOME = file
  try {
    const run = await f.run()
    assert.deepEqual([run.code, run.sent], [1, []])
    assert.match(run.lines.at(-1), /^AUDIT: FAIL the run could not be recorded in .* \(ENOTDIR\), so a later audit would not know what it saw declined; nothing was sent/)
  } finally { process.env.XDG_STATE_HOME = STATE_HOME }
})

function nativeRun() {
  const { runDir } = newInit()
  mkdirSync(join(runDir, 'native-codex'), { mode: 0o700 })
  writeFileSync(nativeRunFile(runDir), JSON.stringify({ version: 1, grant: 3, maxBudget: 60 }))
  return { runDir, commit: meta(runDir).source_ref.commit, dir: join(STATE_HOME, 'pandastack', 'security-audit', 'native-runs', meta(runDir).source_ref.commit) }
}

await test('a run is recorded once, whatever was in its file, under its commit and only for this user', () => {
  const { runDir, commit, dir } = nativeRun()
  const before = recordedRuns(commit).runs
  assert.ok(!before.includes(runDir))
  recordNativeRun(runDir)
  recordNativeRun(runDir)
  const saved = JSON.parse(readFileSync(nativeRunFile(runDir), 'utf8'))
  assert.deepEqual({ ...saved, id: null }, { version: 1, grant: 3, maxBudget: 60, id: null })
  assert.deepEqual(recordedRuns(commit).runs.filter(r => !before.includes(r)), [runDir])
  assert.equal(statSync(dir).mode & 0o077, 0)
  // An id that is no id, as a path would be, is replaced and never used as a file name.
  writeFileSync(nativeRunFile(runDir), JSON.stringify({ ...saved, id: '../../../../outside' }))
  recordNativeRun(runDir)
  assert.match(readJsonFile(runDir, 'native-codex/native-run.json').id, /^[0-9a-f-]{36}$/)
  assert.ok(!existsSync(join(STATE_HOME, 'outside.json')))
})

await test('a run that does not say its commit is not recorded', () => {
  const { runDir } = nativeRun()
  for (const commit of [undefined, '../elsewhere', 7]) {
    writeFileSync(join(runDir, 'run-metadata.json'), JSON.stringify({ source_ref: { commit } }))
    assert.throws(() => recordNativeRun(runDir), /does not say which commit it audits/)
  }
})

await test('another directory at the path of a recorded run is not that run, and neither is a path where nothing is left', () => {
  const { runDir, commit } = nativeRun()
  recordNativeRun(runDir)
  renameSync(runDir, `${runDir}-gone`)
  assert.ok(!recordedRuns(commit).runs.includes(runDir))
  cpSync(`${runDir}-gone`, runDir, { recursive: true })
  assert.ok(recordedRuns(commit).runs.includes(runDir), 'the same run, moved back')
  for (const other of [{ version: 1 }, { version: 1, id: '00000000-0000-4000-8000-000000000000' }]) {
    writeFileSync(nativeRunFile(runDir), JSON.stringify(other))
    assert.ok(!recordedRuns(commit).runs.includes(runDir), JSON.stringify(other))
  }
})

await test('a record that is no record is named, and the others are still read; an unfinished write is no record', () => {
  const { runDir, commit, dir } = nativeRun()
  recordNativeRun(runDir)
  const bad = ['{', 'null', '{"version":1}', '{"version":1,"run":"relative/run"}', '{"version":2,"run":"/x"}']
  bad.forEach((text, i) => writeFileSync(join(dir, `bad-${i}.json`), text))
  writeFileSync(join(dir, 'half.json.tmp'), '{')
  const { runs, unreadable } = recordedRuns(commit)
  assert.ok(runs.includes(runDir))
  assert.deepEqual(unreadable.map(u => u.run), bad.map((_, i) => join(dir, `bad-${i}.json`)))
  assert.ok(unreadable.every(u => u.why !== ''))
})

await test('without an absolute XDG_STATE_HOME the record lies under ~/.local/state', () => {
  const { runDir, commit } = nativeRun(), home = process.env.HOME
  try {
    for (const [i, value] of [undefined, '', 'relative'].entries()) {
      process.env.HOME = join(sandbox, `home-${i}`)
      if (value === undefined) delete process.env.XDG_STATE_HOME
      else process.env.XDG_STATE_HOME = value
      recordNativeRun(runDir)
      assert.equal(readdirSync(join(process.env.HOME, '.local', 'state', 'pandastack', 'security-audit', 'native-runs', commit)).length, 1)
      assert.deepEqual(recordedRuns(commit).runs, [runDir])
    }
  } finally { process.env.HOME = home; process.env.XDG_STATE_HOME = STATE_HOME }
})

await test('prior-runs.json says which runs the person named, also one in the repository\'s own audit directory', () => {
  const repo = mkRepo(undefined, 'nr-named')
  const [one, two] = [init([repo, '--full']).runDir, init([repo, '--full']).runDir]
  const third = init([repo, '--full', '--prior', one])
  assert.ok(third.ok, third.stdout)
  assert.deepEqual(readJsonFile(third.runDir, 'prior-runs.json').map(p => [p.path, p.named, p.source]), [[one, true, 'default'], [two, undefined, 'default']])
})
