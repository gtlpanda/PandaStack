// prepareHunt sets an earlier hunt's ledger aside. When the disk refuses that write part way, nothing half-written may stay
// under a name the reviews read: a damaged ledger may hide a decline, so it would hold every branch in the repository.
// The write really fails: prepareHunt runs in a process whose files may not grow past a limit smaller than the ledger.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import nodeTest from 'node:test'
import { test as workflowTest } from '../../../scripts/workflow-harness.mjs'
import { emptyLedger, saveRun, writeLedger } from '../../../core/skills/findings/findings.mjs'
import { archiveLedger, prepareHunt } from '../skills/bughunt/land.mjs'
import { reviewStatus } from '../skills/bughunt/review-status.mjs'

const test = import.meta.main ? nodeTest : workflowTest

const LAND = new URL('../skills/bughunt/land.mjs', import.meta.url).href
const LIMIT_KB = 1024 // far above every other file prepareHunt and git write here
const LEDGER_PADDING = 2 * LIMIT_KB * 1024

const FINDING = {
  finding_id: 'F1', file_path: 'a.js', line_range: [1, 1], bug_category: 'logic', severity: 'LOW', confidence: 85,
  title: 'a long finding', description: 'd'.repeat(LEDGER_PADDING), failure_scenario: { trigger: 't', path: 'a.js:1', observable: 'o' },
  expected_behavior: 'e', actual_behavior: 'a', evidence: [{ file: 'a.js', line: 1, quote: 'changed' }],
  verification_status: 'candidate', fix_status: 'none', history: [], test_results: [],
}

// Runs prepareHunt where no file may grow past LIMIT_KB. Returns the error code a too large write gets there, and its result.
function prepareHuntOnFullDisk(options, work) {
  const file = join(work, 'prepare.mjs')
  writeFileSync(file, `
    import { rmSync, writeFileSync } from 'node:fs'
    const { land, options, probe, size } = JSON.parse(process.argv[2])
    let probed = null
    try { writeFileSync(probe, 'x'.repeat(size)) } catch (e) { probed = e.code }
    rmSync(probe, { force: true })
    const { prepareHunt } = await import(land)
    console.log(JSON.stringify({ probed, prep: prepareHunt(options) }))`)
  const r = spawnSync('bash', ['-c', `ulimit -S -f ${LIMIT_KB} && exec "$@"`, 'bash', process.execPath, file,
    JSON.stringify({ land: LAND, options, probe: join(work, 'probe'), size: LEDGER_PADDING })], { encoding: 'utf8', timeout: 60_000 })
  assert.equal(r.status, 0, `prepareHunt did not return (${r.signal}): ${r.stdout}${r.stderr}`)
  return JSON.parse(r.stdout.trim().split('\n').at(-1))
}

await test('a ledger archive the disk cut short holds no other branch, loses nothing and can be retried', () => {
  const work = mkdtempSync(join(realpathSync(tmpdir()), 'archive-partial-')), repo = join(work, 'repo')
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim()
  const commit = (file, text) => {
    writeFileSync(join(repo, file), text)
    git('add', '-A'); git('commit', '-q', '-m', `change ${file}`)
    return git('rev-parse', 'HEAD')
  }
  try {
    execFileSync('git', ['init', '-q', '-b', 'main', repo], { stdio: 'pipe' })
    git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid')
    commit('a.js', 'a\n')
    git('switch', '-qc', 'other'); const otherHead = commit('b.js', 'b\n')
    git('switch', '-qc', 'feat', 'main'); const head = commit('a.js', 'changed\n')

    // An earlier finished hunt of feat, whose findings were capped at its head.
    const hunt = { repo, target: 'feat', base: 'main' }
    const first = prepareHunt({ ...hunt, stamp: 'first' })
    assert.ok(first.stateDir, JSON.stringify(first))
    const capped = saveRun(emptyLedger(first.key), { key: first.key, target: { kind: 'branch', label: 'feat', head } },
      { status: 'done', findings: [], capped: true }, '2026-01-01T00:00:00.000Z')
    const text = JSON.stringify({ ...capped, findings: [FINDING] })
    writeFileSync(join(first.stateDir, 'ledger.json'), text)
    const otherStatus = () => reviewStatus(repo, otherHead, { base: 'main' })
    assert.notEqual(otherStatus().blocked, true, `other is held before the archive: ${otherStatus().reason}`)

    const { probed, prep } = prepareHuntOnFullDisk({ ...hunt, stamp: 'full' }, work)
    assert.equal(probed, 'EFBIG', 'a write larger than the limit must fail for this test to mean anything')

    assert.equal(prep.error, 'ledger', JSON.stringify(prep))
    assert.deepEqual(readdirSync(first.stateDir).filter(name => name.startsWith('ledger')), ['ledger.json'], 'no part of an archive, and no temporary file')

    const after = otherStatus()
    assert.notEqual(after.blocked, true, `a failed ledger archive blocks the review of an unrelated branch: ${after.reason}`)
    const ledgers = readdirSync(first.stateDir).filter(name => /^ledger.*\.json$/.test(name))
    assert.ok(ledgers.some(name => readFileSync(join(first.stateDir, name), 'utf8') === text), `the earlier ledger is lost: ${ledgers.join(', ')}`)

    const retried = prepareHunt({ ...hunt, stamp: 'retry' })
    assert.ok(retried.stateDir, `the hunt cannot be retried once there is space: ${JSON.stringify(retried)}`)
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})

await test('an archive name taken after it was found free is never written over: the ledger stays where it was', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'archive-taken-')))
  try {
    const file = join(dir, 'ledger.json')
    writeLedger(file, { ...emptyLedger('k'), cappedHeads: ['a'.repeat(40)] })
    const text = readFileSync(file, 'utf8')
    symlinkSync(join(dir, 'gone'), join(dir, 'ledger-s1.json')) // looks free to existsSync, and is taken
    assert.throws(() => archiveLedger(dir, 's1', 'k'), /ledger-s1\.json was just made by another hunt/)
    assert.equal(readFileSync(file, 'utf8'), text)
    assert.equal(existsSync(join(dir, 'gone')), false, 'nothing is written through the link')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
