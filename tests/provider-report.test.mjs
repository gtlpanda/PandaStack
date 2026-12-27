import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, summary } from '../scripts/workflow-harness.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const cli = join(root, 'scripts/pandastack.mjs')
const privateText = 'PRIVATE_REQUEST_TEXT'
const head = 'a'.repeat(40)
const runDir = 'bughunt/sample/native/hunt-123'
const report = (cwd, ...args) => spawnSync(process.execPath, [cli, 'provider-report', ...args],
  { cwd, encoding: 'utf8', timeout: 15000 })

function fixture(run) {
  const dir = mkdtempSync(join(root, '.provider-report-test-'))
  const repo = join(dir, 'repo')
  const put = (file, value) => {
    const path = join(repo, '.git', file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value))
  }
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
    const init = spawnSync('git', ['init', '-q', '--template=', repo], { encoding: 'utf8', env })
    assert.equal(init.status, 0, init.stderr)
    run({ dir, repo, put })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function row(provider, step, completed = 0, declined = 0, ended = 0, unknown = 0) {
  return { provider, step, completed, declined, ended, unknown }
}

await test('reports step outcomes once and prints only fixed labels and counts', () => fixture(({ dir, repo, put }) => {
  const leaf = { id: '002-hunter', role: 'hunter', label: 'hunt: security' }
  const receipt = {
    version: 1, kind: 'provider_refusal', retryable: false, repository: join(repo, '.git'),
    run: { id: 'hunt-123', directory: runDir },
    target: { kind: 'branch', label: privateText, base: 'main', head },
    observedAt: '2026-12-26T12:00:00.000Z', leaf,
    protocol: { path: runDir + '/002-hunter.jsonl', event: 'error', line: 1, bytes: 10, sha256: 'a'.repeat(64) },
    statusPath: runDir + '/status.json',
  }
  put('bughunt/incidents/archived.json', receipt)
  put('native-hunt-refusal.json', receipt)
  put(runDir + '/status.json', {
    version: 1, state: 'blocked', run: { id: 'hunt-123', head },
    leaves: [
      { ...leaf, state: 'blocked' },
      { id: '004-hunter', role: 'hunter', label: 'hunt: contract', state: 'pending' },
      { id: '005-reproducer', role: 'reproducer', label: privateText, state: 'active' },
    ],
  })
  const schema = { type: 'object', properties: { answer: { type: 'string' } },
    required: ['answer'], additionalProperties: false }
  for (const [id, result] of [['001', { answer: privateText }], ['006', {}]]) {
    put(runDir + '/' + id + '.schema.json', schema)
    put(runDir + '/' + id + '.result.json', result)
  }
  put(runDir + '/001-impact-mapper.jsonl', '{"type":"turn.completed"}\n')
  put(runDir + '/003-skeptic.jsonl', JSON.stringify({ type: 'turn.failed', error: { message: privateText } }) + '\n')
  put(runDir + '/006-advisor.jsonl', '{"type":"turn.completed"}\n')
  put('bughunt/sample/fills/fill/ledger.json', {
    version: 1, key: 'sample', findings: [], status: 'done', target: { head },
    runs: [{ head, status: 'done' }], fill: { provider: 'claude', lenses: ['security'] },
    coverage: [{ lens: 'security', provider: 'claude', status: 'partial', note: privateText }],
  })

  const result = report(dir, '--repo', repo, '--json')
  assert.equal(result.status, 0, result.stderr)
  assert.equal((result.stdout + result.stderr).includes(privateText), false)
  assert.deepEqual(JSON.parse(result.stdout), [
    row('claude', 'security', 1),
    row('codex', 'advisor', 0, 0, 0, 1),
    row('codex', 'contract', 0, 0, 0, 1),
    row('codex', 'impact-mapper', 1),
    row('codex', 'reproducer', 0, 0, 0, 1),
    row('codex', 'security', 0, 1),
    row('codex', 'skeptic', 0, 0, 1),
  ])
}))

await test('treats absent, corrupt and symlinked records as unknown', () => fixture(({ repo, put }) => {
  put('bughunt/missing/intake.json', {})
  put('bughunt/broken/ledger.json', '{"request":"' + privateText)
  put('bughunt/incidents/bad.json', '{"prompt":"' + privateText)
  put('bughunt/sample/ledger.json', {
    version: 1, key: 'sample', findings: [], status: 'done', target: { head },
    runs: [{ head, status: 'done' }],
    coverage: [{ lens: 'logic', status: 'covered', provider: 'claude' }],
  })
  mkdirSync(join(repo, '.git/bughunt/linked'))
  symlinkSync('../sample/ledger.json', join(repo, '.git/bughunt/linked/ledger.json'))
  const result = report(repo, '--json')
  assert.equal(result.status, 0, result.stderr)
  assert.equal((result.stdout + result.stderr).includes(privateText), false)
  assert.deepEqual(JSON.parse(result.stdout), [
    row('claude', 'logic', 1),
    row('unknown', 'ledger', 0, 0, 0, 3),
    row('unknown', 'refusal', 0, 0, 0, 1),
  ])
}))

await test('prints a readable header with an empty store and rejects invalid options', () => fixture(({ repo, dir }) => {
  const result = report(repo)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /^provider\s+step\s+completed\s+declined\s+ended\s+unknown\s*$/)
  for (const bad of [report(repo, '--repo'), report(repo, '--repo', '--json'),
    report(repo, '--json', '--json'), report(repo, privateText), report(dir, '--repo', 'missing')]) {
    assert.equal(bad.status, 1)
    assert.equal(bad.stdout, '')
    assert.equal(bad.stderr.includes(privateText), false)
  }
}))

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = summary().fail ? 1 : 0
