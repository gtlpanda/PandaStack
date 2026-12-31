// Exercise provider-report and its retained-record reader on local fixtures.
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

const failedLog = JSON.stringify({ type: 'turn.failed', error: { message: privateText } })
const declinedLog = JSON.stringify({ type: 'error', message: 'This content was flagged for possible cybersecurity risk.' })
const goodLog = '{"type":"turn.completed"}'

const runAt = (hour, head) => ({ head, at: `2026-12-26T${hour}:00:00.000Z`, mode: 'fix', status: 'done' })
const logicCoverage = [{ lens: 'logic', status: 'covered' }]
function logicLedger(runs, fields = {}) {
  return { version: 1, key: 'sample', findings: [], runs, status: 'done',
    target: { head: runs.at(-1).head }, coverage: logicCoverage, ...fields }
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
  // Receipts an older version kept are not read: the step's own log is the one record.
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
  put(runDir + '/002-hunter.jsonl', declinedLog)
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

await test('provider-report keeps the exact text, JSON and diagnostics for a mixed fixture', () => fixture(({ repo, put }) => {
  put(runDir + '/001-advisor.jsonl', '{"type":"turn.failed"}\n')
  put('bughunt/broken/ledger.json', '{')
  const text = report(repo)
  const json = report(repo, '--json')
  assert.equal(text.status, 0)
  assert.equal(json.status, 0)
  assert.equal(text.stdout, 'provider\tstep\tcompleted\tdeclined\tended\tunknown\n' +
    'codex\tadvisor\t0\t0\t1\t0\nunknown\tledger\t0\t0\t0\t1\n')
  const expected = [row('codex', 'advisor', 0, 0, 1), row('unknown', 'ledger', 0, 0, 0, 1)]
  assert.equal(json.stdout, JSON.stringify(expected, null, 2) + '\n')
  for (const result of [text, json]) assert.equal(result.stderr, 'unknown "bughunt/broken/ledger.json"\n')
}))

await test('the shared reader supplies native leaves, protocol records, and ledger-only runs', async () => {
  const { scanHuntRecords } = await import('../scripts/provider-report.mjs')
  assert.equal(typeof scanHuntRecords, 'function')
  fixture(({ repo, put }) => {
    const path = runDir + '/001-advisor.jsonl'
    put(path, '{"type":"item.completed","item":{"type":"command_execution","exit_code":2}}\n{\n{"type":"turn.failed"}\n')
    put(runDir + '/002-hunter.jsonl.stderr', '')
    put(runDir + '/result.json', '{')
    put('bughunt/sample/ledger.json', '{')
    put('bughunt/claude/run.js', '')
    put('bughunt/claude/input.json', {})
    put('bughunt/claude/result.json', {
      head, status: 'done', coverage: [{ lens: 'logic', status: 'covered' }], findings: [], history: [],
    })
    put('bughunt/claude/ledger.json', {
      version: 1, key: 'claude', findings: [], status: 'done', target: { head },
      runs: [{ head, status: 'done' }], coverage: [{ lens: 'logic', status: 'covered' }],
    })
    const steps = [], events = [], issues = [], runs = []
    scanHuntRecords(join(repo, '.git'), {
      step: row => steps.push(row), protocol: row => events.push(row),
      issue: row => issues.push(row), run: row => runs.push(row),
    })
    assert.deepEqual(steps, [
      { provider: 'codex', step: 'advisor', outcome: 'ended', path },
      { provider: 'codex', step: 'hunter', outcome: 'unknown', path: runDir + '/002-hunter.jsonl',
        alternate: runDir + '/002-hunter.jsonl.stderr' },
    ])
    assert.deepEqual(events.map(row => [row.path, row.event.type]), [
      [path, 'item.completed'], [path, 'turn.failed'],
    ])
    assert.deepEqual(issues.map(row => [row.path, row.reason]), [
      ['bughunt/sample/ledger.json', 'unknown'], [runDir + '/result.json', 'unknown'], [path, 'damaged protocol'],
      [runDir + '/002-hunter.jsonl', 'unreadable protocol'],
    ])
    assert.ok(runs.some(row => row.provider === 'claude' && row.kind === 'ledger' && row.graph?.data.head === head && row.usable))
  })
})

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

await test('a fill that wrote only tests has no lens to count and is no unreadable record; one with a lens counts that lens', () => fixture(({ repo, put }) => {
  const ledger = (key, lenses, coverage) => put('bughunt/' + key + '/fills/fill/ledger.json', {
    version: 1, key, findings: [], status: 'done', target: { head }, runs: [{ head, status: 'done' }], fill: { provider: 'claude', lenses, owed: ['F1'] }, coverage,
  })
  ledger('tests-only', ['reproduce'], [])
  ledger('both', ['security', 'reproduce'], [{ lens: 'security', provider: 'claude', status: 'covered' }])
  const result = report(repo, '--json')
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual([JSON.parse(result.stdout), result.stderr], [[row('claude', 'security', 1)], ''])
  ledger('empty', ['security'], [])
  assert.deepEqual(JSON.parse(report(repo, '--json').stdout), [row('claude', 'ledger', 0, 0, 0, 1), row('claude', 'security', 1)])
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

await test('counts each declined step once from its log, beside an old receipt for only one of them', () => fixture(({ repo, put }) => {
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

await test('counts the declines a ledger lists when no step log is left, and a malformed list as one unknown step', () => fixture(({ repo, put }) => {
  const declined = ['hunt: security', 'reproduce: F1', privateText, 5]
  put('bughunt/a/ledger.json', logicLedger([{ ...runAt(11, head), declined: ['skeptic: F2'] }, { ...runAt(12, 'b'.repeat(40)), declined }], {
    coverage: [{ lens: 'logic', status: 'covered', provider: 'codex' }, { lens: 'security', status: 'not_covered', declinedBy: 'codex' }],
  }))
  for (const [name, bad] of [['b', 'hunt: logic'], ['c', null], ['d', {}]]) {
    put('bughunt/' + name + '/ledger.json', logicLedger([{ ...runAt(13, head), declined: bad }], { coverage: [{ lens: 'logic', status: 'covered', provider: 'codex' }] }))
  }
  const result = report(repo, '--json')
  assert.equal(result.status, 0, result.stderr)
  assert.equal((result.stdout + result.stderr).includes(privateText), false)
  assert.doesNotMatch(result.stderr, /step records/)
  assert.deepEqual(JSON.parse(result.stdout), [
    row('codex', 'logic', 4), row('codex', 'reproducer', 0, 1), row('codex', 'security', 0, 1), row('codex', 'skeptic', 0, 1),
    row('codex', 'step', 0, 1, 0, 4), row('unknown', 'run', 0, 0, 0, 1),
  ])
}))

await test('counts a decline from the saved list when its own log is gone or damaged', () => {
  const listed = ['hunt: security', 'reproduce: F1'], ended = row('codex', 'skeptic', 0, 0, 1)
  const once = [row('codex', 'reproducer', 0, 1), row('codex', 'security', 0, 1)]
  const log = (name, text) => [runDir + '/' + name + '.jsonl', text]
  const saved = [runDir + '/result.json', { ...graphResult('done'), declined: listed }]
  // A hunt that was killed left no result: only its ledger has the list.
  const killed = declined => ['bughunt/sample/ledger.json', logicLedger([{ ...runAt(11, head), status: 'escalate', duration_s: 0, declined }])]
  const at = 'bughunt/sample/native/hunt-' + Date.parse(runAt(11, head).at)
  for (const [name, files, expected] of [
    ['both logs', [saved, log('002-hunter', declinedLog), log('003-reproducer', declinedLog), log('004-skeptic', failedLog)], [...once, ended]],
    ['both logs gone', [saved, log('004-skeptic', failedLog)], [...once, ended]],
    ['one log gone', [saved, log('003-reproducer', declinedLog), log('004-skeptic', failedLog)], [...once, ended]],
    ['both logs damaged', [saved, log('002-hunter', '{'), log('003-reproducer', '{'), log('004-skeptic', failedLog)], [...once, ended]],
    ['another reproducer failed', [saved, log('002-hunter', '{'), log('003-reproducer', failedLog), log('004-reproducer', '{')],
      [row('codex', 'reproducer', 0, 1, 1), row('codex', 'security', 0, 1)]],
    ['another reproducer succeeded', [[saved[0], { ...saved[1], status: 'escalate' }], log('002-hunter', '{'),
      log('004-reproducer', { type: 'turn.completed' })], [row('codex', 'reproducer', 0, 1, 0, 1), row('codex', 'security', 0, 1)]],
    ['no list', [log('002-hunter', '{')], [row('codex', 'hunter', 0, 0, 0, 1)]],
    ['one of two damaged', [[saved[0], { ...saved[1], declined: ['reproduce: F1', 'reproduce: F2'] }],
      log('003-reproducer', declinedLog), log('004-reproducer', '{')], [row('codex', 'reproducer', 0, 2)]],
    ['a killed hunt', [killed(listed), [at + '/003-reproducer.jsonl', '{'], [at + '/004-skeptic.jsonl', failedLog]], [...once, ended]],
    ['a killed hunt, no lens declined', [killed(['reproduce: F1']), [at + '/003-reproducer.jsonl', '{']], [row('codex', 'reproducer', 0, 1)]],
  ]) fixture(({ repo, put }) => {
    for (const [file, value] of files) put(file, value)
    const result = report(repo, '--json')
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout), expected, name)
    assert.doesNotMatch(result.stderr, /without its log/)
  })
})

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

function callWithHook({ dir, repo }, source, env = {}, command = 'provider-report') {
  const file = join(dir, 'hook.mjs')
  writeFileSync(file, source)
  return spawnSync(process.execPath, ['--import', file, cli, command, '--json'], {
    cwd: repo, encoding: 'utf8', timeout: 15000, env: { ...process.env, ...env },
  })
}

await test('counts retained Claude snapshots once and identifies the current ledger', () => fixture(({ repo, put }) => {
  const group = 'bughunt/sample'
  const earlier = runAt(11, head), later = runAt(12, 'b'.repeat(40))
  const archived = group + '/ledger-20261226T113000Z.json'
  put(group + '/run.js', '')
  put(group + '/input.json', {})
  put(archived, logicLedger([earlier]))
  put(group + '/ledger.json', logicLedger([earlier, later]))
  put(group + '/result.json', { ...graphResult('done', logicCoverage), head: later.head })
  const result = report(repo, '--json')
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), [row('claude', 'logic', 2)])
  assert.match(result.stderr, /current "bughunt\/sample\/ledger\.json"/)
  assert.ok(result.stderr.includes('superseded "' + archived + '"'), result.stderr)
}))

await test('does not double-count a Claude graph result or a native mirror of the current ledger', () => fixture(({ repo, put }) => {
  const group = 'bughunt/sample'
  const earlier = runAt(11, head), later = { ...runAt(12, 'b'.repeat(40)), duration_s: 60 }
  const started = Date.parse(later.at) - 60000
  const native = group + '/native/20261226T115900Z-' + started
  const archived = group + '/ledger-20261226T115900Z.json'
  put(group + '/run.js', '')
  put(group + '/input.json', {})
  put(group + '/result.json', graphResult('done', logicCoverage))
  put(archived, logicLedger([earlier]))
  put(group + '/ledger.json', logicLedger([later]))
  put(native + '/result.json', { ...graphResult('done', logicCoverage), head: later.head })
  put(native + '/001-skeptic.jsonl', failedLog)
  const result = report(repo, '--json')
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), [row('claude', 'logic', 1), row('codex', 'skeptic', 0, 0, 1)])
  assert.ok(result.stderr.includes('current "' + native + '"'), result.stderr)
  assert.ok(result.stderr.includes('superseded "' + archived + '"'), result.stderr)
}))

await test('keeps a distinct retained workflow result beside the current Claude ledger', () => fixture(({ repo, put }) => {
  const group = 'bughunt/sample'
  put(group + '/run.js', '')
  put(group + '/input.json', {})
  put(group + '/result.json', graphResult('done', logicCoverage))
  put(group + '/ledger.json', logicLedger([runAt(11, head), runAt(12, 'b'.repeat(40))]))
  const result = report(repo, '--json')
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), [row('claude', 'logic', 2)])
  assert.ok(result.stderr.includes('superseded "' + group + '/result.json"'), result.stderr)
}))

await test('counts an earlier summary with no retained per-step evidence as unknown', () => fixture(({ repo, put }) => {
  const group = 'bughunt/sample'
  put(group + '/run.js', '')
  put(group + '/input.json', {})
  put(group + '/ledger.json', logicLedger([runAt(11, head), runAt(12, 'b'.repeat(40))]))
  const result = report(repo, '--json')
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), [row('claude', 'logic', 1), row('unknown', 'run', 0, 0, 0, 1)])
  assert.ok(result.stderr.includes(group + '/ledger.json#runs[0]'), result.stderr)
}))

await test('uses host acceptance to reconcile both retained native hunter orders', () => fixture(({ repo, put }) => {
  const schema = { type: 'object', required: ['lens_token'], properties: { lens_token: { type: 'string' } } }
  for (const [run, tokens] of [
    [runDir, ['logic-q4m7', 'security-w6h1']],
    ['bughunt/sample/native/hunt-124', ['security-w6h1', 'logic-q4m7']],
  ]) {
    for (const [offset, lens_token] of tokens.entries()) {
      const id = String(offset + 2).padStart(3, '0')
      put(run + '/' + id + '-hunter.jsonl', goodLog)
      put(run + '/' + id + '.schema.json', schema)
      put(run + '/' + id + '.result.json', { lens_token })
    }
    put(run + '/result.json', { ...graphResult('done'), routing: { lenses: ['logic', 'security'] },
      history: ['logic', 'security'].map(lens => ({ node: 'hunt', lens, findings: 0, kept: 0 })) })
  }
  const result = report(repo, '--json')
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), [row('codex', 'logic', 2), row('codex', 'security', 2)])
}))

await test('leaves a malformed summary and a stale coverage snapshot visible as unknown records', () => fixture(({ repo, put }) => {
  const latest = { ...runAt(12, 'b'.repeat(40)), status: 'escalate' }
  put('bughunt/sample/run.js', '')
  put('bughunt/sample/input.json', {})
  put('bughunt/sample/ledger.json', logicLedger([null, latest], { status: 'escalate', target: { head } }))
  const result = report(repo, '--json')
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), [row('claude', 'ledger', 0, 0, 0, 1), row('unknown', 'run', 0, 0, 0, 1)])
}))

await test('uses host routing and token validation to separate hunter outcome rows', () => fixture(({ repo, put }) => {
  const schema = { type: 'object', required: ['lens_token'], properties: { lens_token: { type: 'string' } } }
  for (const [id, lens_token] of [['002', 'contract-r8v2'], ['003', 'contract-r8v2'], ['004', 'errors-fake']]) {
    put(runDir + '/' + id + '-hunter.jsonl', goodLog)
    put(runDir + '/' + id + '.schema.json', schema)
    put(runDir + '/' + id + '.result.json', { lens_token })
  }
  put(runDir + '/result.json', { ...graphResult('done'), routing: { lenses: ['logic', 'contract', 'errors'] } })
  const result = report(repo, '--json')
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), [
    row('codex', 'contract', 1), row('codex', 'errors', 0, 0, 0, 1), row('codex', 'logic', 0, 0, 0, 1),
  ])
}))

await test('counts a declined step in a native directory with an older name', () => fixture(({ repo, put }) => {
  const leaf = { id: '001-hunter', role: 'hunter', label: 'legacy hunter' }
  put('bughunt/sample/native/run/status.json', {
    version: 1, state: 'blocked', run: { id: 'run', head }, leaves: [{ ...leaf, state: 'blocked' }],
  })
  put('bughunt/sample/native/run/001-hunter.jsonl', declinedLog)
  const result = report(repo, '--json')
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), [row('codex', 'hunter', 0, 1)])
}))

await test('keeps readable fills when the native directory is unavailable', () => fixture(({ repo, put }) => {
  put('bughunt/sample/native', 'not a directory')
  put('bughunt/sample/fills/fill/ledger.json', logicLedger([runAt(11, head)], {
    fill: { provider: 'claude', lenses: ['logic'] },
  }))
  const result = report(repo, '--json')
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), [row('claude', 'logic', 1), row('unknown', 'run', 0, 0, 0, 1)])
  assert.match(result.stderr, /bughunt\/sample\/native"/)
}))

await test('uses successful host impact history even after a later failure', () => fixture(({ repo, put }) => {
  const schema = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] }
  put(runDir + '/001-impact-mapper.jsonl', goodLog)
  put(runDir + '/001.schema.json', schema)
  put(runDir + '/001.result.json', { answer: privateText })
  put(runDir + '/002-hunter.jsonl', failedLog)
  put(runDir + '/result.json', { ...graphResult('escalate'), routing: { lenses: ['logic'] },
    history: [{ node: 'impact', callers: 0, protections: 0 }] })
  const result = report(repo, '--json')
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), [row('codex', 'impact-mapper', 1), row('codex', 'logic', 0, 0, 1)])
}))

await test('counts a failure in saved host status even when protocol stdout is empty', () => fixture(({ repo, put }) => {
  const leaf = { id: '001-hunter', role: 'hunter', label: 'hunt: logic' }
  put(runDir + '/001-hunter.jsonl', declinedLog)
  put(runDir + '/status.json', {
    version: 1, state: 'blocked', run: { id: 'hunt-123', head },
    leaves: [{ ...leaf, state: 'blocked' }, { id: '002-skeptic', role: 'skeptic', label: 'verify: F1', state: 'failed' }],
  })
  put(runDir + '/002-skeptic.jsonl', '')
  put(runDir + '/002-skeptic.jsonl.stderr', privateText)
  const result = report(repo, '--json')
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), [row('codex', 'logic', 0, 1), row('codex', 'skeptic', 0, 0, 1)])
}))

await test('reports an output write error separately from a store read error', () => fixture(f => {
  const result = callWithHook(f, `import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const write = fs.writeSync
fs.writeSync = (fd, ...args) => {
  if (fd === 1) throw Object.assign(new Error('fixture destination full'), { code: 'ENOSPC' })
  return write(fd, ...args)
}
syncBuiltinESMExports()
`)
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /could not write.*report/)
}))

await test('does not diagnose a status that appears after its absent snapshot', () => fixture(f => {
  const { repo, put } = f
  const leaf = { id: '001-hunter', role: 'hunter', label: 'hunt: logic' }
  put(runDir + '/001-hunter.jsonl', declinedLog)
  put('staged-status.json', {
    version: 1, state: 'blocked', run: { id: 'hunt-123', head }, leaves: [{ ...leaf, state: 'blocked' }],
  })
  const result = callWithHook(f, `import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const readdir = fs.readdirSync
fs.readdirSync = (file, ...args) => {
  if (file === process.env.FIXTURE_RUN) fs.copyFileSync(process.env.FIXTURE_STAGED, file + '/status.json')
  return readdir(file, ...args)
}
syncBuiltinESMExports()
`, { FIXTURE_RUN: join(repo, '.git', runDir), FIXTURE_STAGED: join(repo, '.git/staged-status.json') })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), [row('codex', 'hunter', 0, 1)])
  assert.doesNotMatch(result.stderr, /unknown.*status\.json/)
}))

await test('counts an archived reproduction once when a newer ledger inherits it', () => fixture(f => {
  const live = 'bughunt/sample/ledger.json'
  const covered = [{ ...logicCoverage[0], provider: 'codex' }]
  const findings = [{
    finding_id: 'F1', head, file_path: 'src/example.js', line_range: [1, 1],
    bug_category: 'logic', severity: 'MEDIUM', confidence: 75, title: 'Empty item', description: 'An empty item is saved.',
    failure_scenario: { trigger: 'Empty item', path: 'Save', observable: 'An empty item is saved' },
    expected_behavior: 'No item is saved.', actual_behavior: 'The empty item is saved.',
    evidence: [{ file: 'src/example.js', line: 1, quote: 'save(item)' }],
    verification_status: 'confirmed', fix_status: 'none', history: [], test_results: [],
    reproduction_artifact: { written: true, verdict: 'ERROR' },
  }]
  f.put(live, logicLedger([runAt(11, head)], { coverage: covered, findings }))
  f.put('bughunt/sample/ledger-later.json', logicLedger([runAt(11, head), runAt(12, head)], { coverage: covered, findings }))
  const result = callWithHook(f, `import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const readdir = fs.readdirSync
let moved = false
fs.readdirSync = (file, ...args) => {
  const entries = readdir(file, ...args)
  if (!moved && file === process.env.FIXTURE_STATE) {
    moved = true
    fs.renameSync(file + '/ledger.json', file + '/ledger-first.json')
  }
  return entries
}
syncBuiltinESMExports()
`, { FIXTURE_STATE: join(f.repo, '.git/bughunt/sample'), PANDASTACK_PAPERCUT_DIR: f.dir }, 'problems')
  assert.equal(result.status, 0, result.stderr)
  const { diagnostics, tooFewToTell } = JSON.parse(result.stdout)
  const errors = tooFewToTell.filter(r => r.kind === 'reproduction-error')
  assert.deepEqual(errors.map(r => [r.count, r.total, r.example.path]),
    [[1, 1, join(f.repo, '.git/bughunt/sample/ledger-first.json')]])
  assert.ok(diagnostics.some(d => d.message === 'reproduction run unknown' && d.path.endsWith('/ledger-later.json')))
  assert.equal(diagnostics.some(d => d.path.endsWith('/ledger.json')), false)
}))

await test('does not diagnose a native result published after its absent snapshot', () => fixture(f => {
  f.put(runDir + '/001-advisor.jsonl', failedLog)
  f.put('staged-result.json', graphResult('done'))
  const result = callWithHook(f, `import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const readdir = fs.readdirSync
fs.readdirSync = (file, ...args) => {
  if (file === process.env.FIXTURE_RUN) fs.copyFileSync(process.env.FIXTURE_STAGED, file + '/result.json')
  return readdir(file, ...args)
}
syncBuiltinESMExports()
`, { FIXTURE_RUN: join(f.repo, '.git', runDir), FIXTURE_STAGED: join(f.repo, '.git/staged-result.json'),
    PANDASTACK_PAPERCUT_DIR: f.dir }, 'problems')
  assert.equal(result.status, 0, result.stderr)
  const { diagnostics, tooFewToTell } = JSON.parse(result.stdout)
  assert.equal(diagnostics.some(({ path }) => path.endsWith('/result.json')), false)
  assert.ok(tooFewToTell.some(row => row.kind === 'step-outcome' && row.name === 'Step ended'))
}))

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = summary().fail ? 1 : 0
