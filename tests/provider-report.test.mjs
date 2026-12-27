import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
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
      { id: '001-impact-mapper', role: 'impact-mapper', label: 'impact map', state: 'completed' },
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

function receiptFor(repo, directory, leaf) {
  return {
    version: 1, kind: 'provider_refusal', retryable: false, repository: join(repo, '.git'),
    run: { id: directory.split('/').at(-1), directory },
    target: { kind: 'branch', label: privateText, base: 'main', head },
    observedAt: '2026-12-26T12:00:00.000Z', leaf,
    protocol: { path: directory + '/' + leaf.id + '.jsonl', event: 'error', line: 1, bytes: 10, sha256: 'a'.repeat(64) },
    statusPath: directory + '/status.json',
  }
}

const failedLog = JSON.stringify({ type: 'turn.failed', error: { message: privateText } })
const declinedLog = JSON.stringify({ type: 'error', message: 'This content was flagged for possible cybersecurity risk.' })
const goodLog = '{"type":"turn.completed"}'
const graphResult = (status, coverage = []) => ({ head, status, coverage, findings: [], history: [] })

await test('counts autobuild native runs and ordinary Claude results independently of fill markers', () => fixture(({ repo, put }) => {
  const group = 'bughunt/mixed'
  const native = group + '/native/20261226T150000Z-123'
  put(group + '/run.js', '')
  put(group + '/input.json', {})
  put(group + '/result.json', graphResult('done', [{ lens: 'logic', status: 'covered' }]))
  put(group + '/ledger.json', {
    version: 1, key: 'mixed', findings: [], status: 'escalate', target: { head },
    runs: [{ status: 'escalate', head }], coverage: [],
  })
  put(native + '/001-impact-mapper.jsonl', failedLog)
  put('bughunt/fill-attempts/' + head + '-claude-security', '')
  put(group + '/native/unrecognized/copy.json', {})
  const result = report(repo, '--json')
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), [
    row('claude', 'logic', 1), row('codex', 'impact-mapper', 0, 0, 1), row('unknown', 'run', 0, 0, 0, 1),
  ])
  assert.ok(result.stderr.includes(group + '/native/unrecognized'), result.stderr)
  assert.equal(result.stderr.includes('fill-attempts'), false)
}))

await test('attributes a standalone unstamped Claude ledger to the documented workflow', () => fixture(({ repo, put }) => {
  put('bughunt/standard/run.js', '')
  put('bughunt/standard/input.json', {})
  put('bughunt/standard/ledger.json', {
    version: 1, key: 'standard', findings: [], status: 'done', target: { head },
    runs: [{ head, status: 'done' }], coverage: [{ lens: 'logic', status: 'covered' }],
  })
  const result = report(repo, '--json')
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), [row('claude', 'logic', 1)])
}))

await test('counts each declined leaf once when a run saves only the first receipt', () => fixture(({ repo, put }) => {
  const first = { id: '001-hunter', role: 'hunter', label: 'hunt: security' }
  const second = { id: '002-hunter', role: 'hunter', label: 'hunt: contract' }
  put('bughunt/incidents/first.json', receiptFor(repo, runDir, first))
  put('native-hunt-refusal.json', receiptFor(repo, runDir, first))
  put(runDir + '/status.json', {
    version: 1, state: 'blocked', run: { id: 'hunt-123', head },
    leaves: [first, second].map(leaf => ({ ...leaf, state: 'blocked' })),
  })
  for (const leaf of [first, second]) put(runDir + '/' + leaf.id + '.jsonl', declinedLog)
  const result = report(repo, '--json')
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), [row('codex', 'contract', 0, 1), row('codex', 'security', 0, 1)])
}))

await test('picks up a receipt published just before the blocked status is read', () => fixture(({ dir, repo, put }) => {
  const leaf = { id: '001-hunter', role: 'hunter', label: 'hunt: logic' }
  put('pending-receipt.json', receiptFor(repo, runDir, leaf))
  put(runDir + '/status.json', {
    version: 1, state: 'blocked', run: { id: 'hunt-123', head }, leaves: [{ ...leaf, state: 'blocked' }],
  })
  const hook = join(dir, 'publish-receipt.mjs')
  writeFileSync(hook, `import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const open = fs.openSync
fs.openSync = function(file, ...rest) {
  if (file === process.env.FIXTURE_STATUS) {
    fs.copyFileSync(process.env.FIXTURE_PENDING, process.env.FIXTURE_RECEIPT)
  }
  return open(file, ...rest)
}
syncBuiltinESMExports()
`)
  const result = spawnSync(process.execPath, ['--import', hook, cli, 'provider-report', '--json'], {
    cwd: repo, encoding: 'utf8', timeout: 15000,
    env: {
      ...process.env, FIXTURE_STATUS: join(repo, '.git', runDir, 'status.json'),
      FIXTURE_PENDING: join(repo, '.git/pending-receipt.json'),
      FIXTURE_RECEIPT: join(repo, '.git/native-hunt-refusal.json'),
    },
  })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), [row('codex', 'logic', 0, 1)])
}))

await test('requires host success evidence for a schema-valid successful protocol event', () => fixture(({ repo, put }) => {
  const schema = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] }
  for (const [id, status] of [['hunt-123', 'escalate'], ['hunt-124', 'done']]) {
    const directory = 'bughunt/sample/native/' + id
    put(directory + '/001-impact-mapper.jsonl', goodLog)
    put(directory + '/001.schema.json', schema)
    put(directory + '/001.result.json', { answer: privateText })
    put(directory + '/result.json', graphResult(status))
  }
  const result = report(repo, '--json')
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), [row('codex', 'impact-mapper', 1, 0, 0, 1)])
}))

await test('reports a truncated protocol log without counting its terminal event', () => fixture(({ repo, put }) => {
  const logfile = runDir + '/001-impact-mapper.jsonl'
  put(logfile, failedLog + '\n')
  truncateSync(join(repo, '.git', logfile), 16 * 1024 ** 2 + 1)
  const result = report(repo, '--json')
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), [row('codex', 'impact-mapper', 0, 0, 0, 1)])
  assert.match(result.stderr, /truncated/)
  assert.ok(result.stderr.includes(logfile), result.stderr)
  assert.equal(result.stderr.includes(privateText), false)
}))

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = summary().fail ? 1 : 0
