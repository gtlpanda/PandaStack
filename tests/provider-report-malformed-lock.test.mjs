// A native.lock/owner.json that is valid JSON with an unusable time makes only its own hunt unclear: provider-report still
// reports every record, as it does for a lock without a time.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, summary, REPO } from '../scripts/workflow-harness.mjs'

const head = 'a'.repeat(40)
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
const report = repo => spawnSync(process.execPath, [join(REPO, 'scripts/pandastack.mjs'), 'provider-report', '--repo', repo, '--json'],
  { cwd: repo, encoding: 'utf8', timeout: 15000, env })

await test('a lock owner with a malformed time does not hide the other hunt records', () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'provider-report-lock-')))
  const put = (file, value) => {
    const path = join(repo, '.git', file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value))
  }
  try {
    const init = spawnSync('git', ['init', '-q', '--template=', repo], { encoding: 'utf8', env })
    assert.equal(init.status, 0, init.stderr)
    // A healthy finished hunt, and another hunt with a native run folder and a lock.
    put('bughunt/sample/ledger.json', {
      version: 1, key: 'sample', findings: [], status: 'done', target: { head },
      runs: [{ head, status: 'done' }],
      coverage: [{ lens: 'logic', status: 'covered', provider: 'claude' }],
    })
    put('bughunt/locked/native/hunt-123/001-advisor.jsonl', '{"type":"turn.failed"}\n')

    // The lock without a time is the reference: that hunt is unclear and everything is reported.
    put('bughunt/locked/native.lock/owner.json', { pid: 1 })
    const reference = report(repo)
    assert.equal(reference.status, 0, reference.stderr)
    const rows = JSON.parse(reference.stdout)
    assert.ok(rows.some(row => row.provider === 'claude' && row.step === 'logic' && row.completed === 1), reference.stdout)

    put('bughunt/locked/native.lock/owner.json', { pid: 1, at: { toString: 1 } })
    const result = report(repo)
    assert.equal(result.status, 0, `BUGHUNT-F9 one malformed native.lock/owner.json aborts the whole report: ${result.stderr}`)
    assert.deepEqual(JSON.parse(result.stdout), rows, 'BUGHUNT-F9 a malformed lock time changes the reported records')
  } finally { rmSync(repo, { recursive: true, force: true }) }
})

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = summary().fail ? 1 : 0
