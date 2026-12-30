// The hunt report says that files were not limited, whatever kind of run it was: a repair that no reproduction proved, and
// an acceptance test, not only a reproduction. evidence.mjs and findings.mjs run for real, with a `mount` that refuses.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { test, REPO } from '../../../scripts/workflow-harness.mjs'
import { emptyLedger, mergeFindings, writeLedger } from '../../../core/skills/findings/findings.mjs'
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
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'report-files-')))
  try {
    const repo = join(root, 'repo'), git = (...args) => command('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', ...args])
    fs.mkdirSync(repo)
    git('init', '-q', '-b', 'main')
    put(join(repo, 'package.json'), '{"type":"module","scripts":{"test":"node suite.test.mjs"}}')
    put(join(repo, 'suite.test.mjs'), 'process.exitCode = 0\n')
    put(join(repo, 'autobuild.json'), '{"runners":{"node":{"command":"node"}}}')
    put(join(repo, 'features.json'), '{"features":[{"id":"A1","testKind":"node"}]}')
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
    work({ repo, git, state, intake, evidence, report })
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
}
const says = /^Files were not limited: /m
const notice = /^FILES: not limited\. /m

await test('the report says that files were not limited in the repair of a finding without a reproduction', { skip: NO_ISOLATION }, () => hunt(({ git, state, intake, evidence, report }) => {
  const candidate = {
    file_path: 'sum.mjs', line_range: [1, 1], bug_category: 'logic', severity: 'HIGH', confidence: 90, title: 'sum subtracts', description: 'd',
    failure_scenario: { trigger: 't', path: 'p', observable: 'o' }, expected_behavior: 'e', actual_behavior: 'a',
    evidence: [{ file: 'sum.mjs', line: 1, quote: 'a - b' }], source_agent: 'hunter:logic',
  }
  const [finding] = mergeFindings([], [candidate], intake.target.head).findings
  Object.assign(finding, { verification_status: 'confirmed', reproduction_artifact: { written: false, reason: 'no test can show it' } })
  writeLedger(join(state, 'ledger.json'), { ...emptyLedger(intake.key), target: intake.target, status: 'done', findings: [finding] })
  const fix = join(state, 'fix'), id = finding.finding_id
  git('worktree', 'add', '-qb', `bughunt/${intake.key}`, fix, 'HEAD')
  put(join(fix, 'sum.mjs'), 'export const sum = (a, b) => a + b\n')

  const output = evidence('fix', state, id)
  assert.equal(output.split('\n').at(-1), `FIX: PASS ${id}`, output)
  assert.match(output, notice, 'the repair ran without the limit')
  evidence('recheck', state) // as a hunt does before its report
  const text = report()
  assert.ok(says.test(text), `the report does not say that the suite of the repair ran with files not limited:\n${text}`)
}))

await test('the report says that files were not limited in an acceptance run', { skip: NO_ISOLATION }, () => hunt(({ state, intake, evidence, report }) => {
  const flip = { id: 'A1', test: 'suite.test.mjs' }
  fs.writeFileSync(join(state, 'intake.json'), JSON.stringify({ ...intake, acceptance: { file: 'features.json', flips: [flip] } }))
  writeLedger(join(state, 'ledger.json'), { ...emptyLedger(intake.key), target: intake.target, status: 'done', acceptance: [{ ...flip, verdict: null, reason: null }] })

  const output = evidence('recheck', state)
  assert.match(output, /^RECHECK ACCEPTANCE A1: PASS /m, output)
  assert.match(output, notice, 'the acceptance test ran without the limit')
  const text = report()
  assert.ok(says.test(text), `the report does not say that the acceptance test ran with files not limited:\n${text}`)

  const record = join(state, 'evidence/recheck.json')
  fs.writeFileSync(record, fs.readFileSync(record, 'utf8').replaceAll(intake.target.head, '0'.repeat(40)))
  assert.doesNotMatch(report(), says, 'a run of another head is not in this report')
}))
