// The hunt report says that files were not limited when any run at this head was not, also when a later check of the same
// finding stops before it runs anything. evidence.mjs and findings.mjs run for real, with a `mount` that refuses.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import { addFilesNotLimited, emptyLedger, filesNotLimited, mergeFindings, readLedger, saveRun, writeLedger } from '../../../core/skills/findings/findings.mjs'
import { NO_ISOLATION } from './isolation.mjs'

const skill = join(REPO, 'graphs/hunt/skills/bughunt')
const put = (file, text, mode) => { fs.mkdirSync(dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode }) }
const command = (program, args, options) => {
  const result = spawnSync(program, args, { encoding: 'utf8', timeout: 60_000, ...options })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result.stdout.trim()
}

// A repo whose feature branch makes sum subtract, its intake, and the commands of a hunt on a host that refuses the mounts.
const hunt = work => {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'report-later-')))
  try {
    const repo = join(root, 'repo'), git = (...args) => command('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', ...args])
    fs.mkdirSync(repo)
    git('init', '-q', '-b', 'main')
    put(join(repo, 'package.json'), '{"type":"module","scripts":{"test":"node suite.mjs"}}')
    put(join(repo, 'suite.mjs'), "import { sum } from './sum.mjs'\nprocess.exitCode = sum(2, 0) === 2 ? 0 : 1\n")
    put(join(repo, 'sum.mjs'), 'export const sum = (a, b) => a + b\n')
    git('add', '.'); git('commit', '-qm', 'base'); git('checkout', '-q', '-b', 'feature')
    put(join(repo, 'sum.mjs'), 'export const sum = (a, b) => a - b\n')
    git('add', '.'); git('commit', '-qm', 'feature')
    const state = dirname(command(process.execPath, [join(skill, 'intake.mjs'), repo]).split('\n')[0])
    const intake = JSON.parse(fs.readFileSync(join(state, 'intake.json'), 'utf8'))
    put(join(root, 'refuses/mount'), '#!/bin/sh\nexit 32\n', 0o755)
    const env = { ...process.env, PATH: join(root, 'refuses') + delimiter + process.env.PATH }
    const evidence = (...args) => command(process.execPath, [join(skill, 'evidence.mjs'), ...args], { env })
    const report = () => command(process.execPath, [join(REPO, 'core/skills/findings/findings.mjs'), 'report', join(state, 'ledger.json'), join(state, 'evidence')])
    // Puts the bug of sum on the ledger, with these fields, and returns its id.
    const found = fields => {
      const candidate = {
        file_path: 'sum.mjs', line_range: [1, 1], bug_category: 'logic', severity: 'HIGH', confidence: 90, title: 'sum subtracts', description: 'd',
        failure_scenario: { trigger: 't', path: 'p', observable: 'o' }, expected_behavior: 'e', actual_behavior: 'a',
        evidence: [{ file: 'sum.mjs', line: 1, quote: 'a - b' }], source_agent: 'hunter:logic',
      }
      const [finding] = mergeFindings([], [candidate], intake.target.head).findings
      Object.assign(finding, fields)
      writeLedger(join(state, 'ledger.json'), { ...emptyLedger(intake.key), target: intake.target, status: 'done', findings: [finding] })
      return finding.finding_id
    }
    work({ git, state, intake, evidence, report, found })
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
}
const last = output => output.split('\n').at(-1)
const says = /^Files were not limited: /m
const notice = /^FILES: not limited\. /m

await test('the report says that files were not limited in a repair attempt, after a later attempt that changed nothing', { skip: NO_ISOLATION }, () => hunt(({ git, state, intake, evidence, report, found }) => {
  const id = found({ verification_status: 'confirmed', reproduction_artifact: { written: false, reason: 'no test can show it' } })
  const fix = join(state, 'fix')
  git('worktree', 'add', '-qb', `bughunt/${intake.key}`, fix, 'HEAD')

  // The first attempt breaks the suite, which runs with files not limited.
  put(join(fix, 'sum.mjs'), 'export const sum = () => 0\n')
  const first = evidence('fix', state, id)
  assert.equal(last(first), `FIX: FAIL ${id}`, first)
  assert.match(first, /the repair breaks the suite/, first)
  assert.match(first, notice, 'the suite ran without the limit')
  assert.match(report(), says, 'the report after the first attempt')

  // The second changes nothing, so its check runs nothing.
  assert.equal(last(evidence('revert', state, id)), `REVERT: DONE ${id}`)
  const second = evidence('fix', state, id)
  assert.equal(last(second), `FIX: FAIL ${id}`, second)
  assert.match(second, /the repair changed nothing/, second)
  evidence('recheck', state) // as a hunt does before its report
  const text = report()
  assert.ok(says.test(text), `BUGHUNT-F10 the report does not say that the suite of the first attempt ran with files not limited:\n${text}`)
}))

await test('the report says that files were not limited in a reproduction, after a recheck that ran nothing', { skip: NO_ISOLATION }, () => hunt(({ state, intake, evidence, report, found }) => {
  const file = 'tests/sum.test.mjs'
  const id = found({ verification_status: 'reproduced', reproduction_artifact: { written: true, test_file: file } })
  put(join(state, 'repro', id, 'repro.json'), JSON.stringify({ test_file: file }))
  put(join(state, 'repro', id, 'files', file), `import assert from 'node:assert/strict'\nimport { sum } from '../sum.mjs'\nassert.equal(sum(2, 2), 4, 'BUGHUNT-${id} sum subtracts')\n`)
  const first = evidence('repro', state, id)
  assert.equal(last(first), `EVIDENCE: REPRODUCED ${id}`, first)
  assert.match(first, notice, 'the reproduction ran without the limit')
  assert.match(report(), says, 'the report after the reproduction')

  // A changed analysis tree stops the recheck before it runs the test.
  put(join(intake.tree, 'stray.txt'), 'written by a step of the hunt\n')
  const recheck = evidence('recheck', state)
  assert.match(recheck, new RegExp(`^RECHECK ${id}: ERROR `, 'm'), recheck)
  const text = report()
  assert.ok(says.test(text), `BUGHUNT-F10 the report does not say that the reproduction ran with files not limited:\n${text}`)
}))

await test('the report says so when the code of the run removed every record of the hunt', { skip: NO_ISOLATION }, () => hunt(({ state, intake, evidence, report, found }) => {
  const file = 'tests/sum.test.mjs', id = found({ verification_status: 'confirmed' })
  put(join(state, 'repro', id, 'repro.json'), JSON.stringify({ test_file: file }))
  const other = { ...intake, target: { ...intake.target, head: '0'.repeat(40) } }, intakeFile = join(state, 'intake.json')
  // Not limited, the code can write there. It must not decide under which head the record goes back.
  for (const [then, verdict] of [['', 'ERROR'], [`fs.rmSync(${JSON.stringify(intakeFile)})`, 'ERROR'],
    [`fs.writeFileSync(${JSON.stringify(intakeFile)}, ${JSON.stringify(JSON.stringify(other))})\nthrow Error('BUGHUNT-${id}')`, null]]) {
    fs.rmSync(join(state, 'evidence'), { recursive: true, force: true })
    put(join(state, 'repro', id, 'files', file), `import fs from 'node:fs'\nfs.rmSync(${JSON.stringify(join(state, 'evidence'))}, { recursive: true })\n${then}\n`)
    const output = evidence('repro', state, id)
    if (verdict) assert.equal(last(output), `EVIDENCE: ${verdict} ${id}`, output)
    assert.match(report(), says, then)
    put(intakeFile, JSON.stringify(intake))
  }
}))

await test('the report says so for a later hunt that stopped early at a new head', { skip: NO_ISOLATION }, () => hunt(({ git, state, intake, evidence, report, found }) => {
  const file = 'tests/sum.test.mjs', id = found({ verification_status: 'confirmed' })
  git('commit', '-q', '--allow-empty', '-m', 'later')
  const later = dirname(command(process.execPath, [join(skill, 'intake.mjs'), git('rev-parse', '--show-toplevel')]).split('\n')[0])
  assert.equal(later, state)
  const next = JSON.parse(fs.readFileSync(join(state, 'intake.json'), 'utf8'))
  assert.notEqual(next.target.head, intake.target.head)
  put(join(state, 'repro', id, 'repro.json'), JSON.stringify({ test_file: file }))
  put(join(state, 'repro', id, 'files', file), `throw Error('BUGHUNT-${id}')\n`)
  assert.match(evidence('repro', state, id), notice)
  const ledger = join(state, 'ledger.json')
  writeLedger(ledger, saveRun(readLedger(ledger, intake.key), next, { status: 'escalate', reason: 'budget', findings: [] }, new Date().toISOString()))
  const text = report()
  assert.match(text, /The last run stopped early/, text)
  assert.match(text, says, text)
}))

await test('that files were not limited is only ever added, for its own head, and counts also when it cannot be read', () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'files-not-limited-')), evidence = join(dir, 'evidence'), [one, two] = ['1', '2'].map(digit => digit.repeat(40))
  try {
    const says = head => filesNotLimited(evidence, { target: { head }, runs: [] })
    assert.equal(says(one), null)
    addFilesNotLimited(evidence, one, 'first reason')
    addFilesNotLimited(evidence, one, 'second reason')
    assert.deepEqual([says(one), says(two)], ['first reason', null])
    assert.deepEqual(fs.readdirSync(evidence), [`files-not-limited-${one}.json`])
    for (const text of ['', '{', 'null', '[]', '{"problem":""}']) {
      fs.writeFileSync(join(evidence, `files-not-limited-${one}.json`), text)
      assert.ok(says(one), JSON.stringify(text))
    }
    for (const head of ['../x', 'main', one.slice(1), 7]) assert.throws(() => addFilesNotLimited(evidence, head, 'reason'), /full commit id/)
    for (const head of [null, undefined, '']) assert.equal(says(head), null)
    for (const ledger of [{}, { target: null, runs: null }, { runs: [{ head: null }] }]) assert.equal(filesNotLimited(evidence, ledger), null)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
