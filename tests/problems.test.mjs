// Exercise the problem list through saved synthetic hunt and papercut records.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test as nodeTest } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test as workflowTest } from '../scripts/workflow-harness.mjs'

const test = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url ? nodeTest : workflowTest
const cli = fileURLToPath(new URL('../scripts/pandastack.mjs', import.meta.url))
const put = (path, data) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data))
}
const event = (id, command, exit_code, aggregated_output = '', type = 'item.completed') => ({
  type, item: { id, type: 'command_execution', command, exit_code, aggregated_output },
})

await test('tests/problems.test.mjs — counts opportunities and gaps without changing the stores', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'problems-')))
  try {
    const repo = join(root, 'repository'), alias = join(root, 'alias'), second = join(root, 'second')
    for (const dir of [repo, second]) {
      const init = spawnSync('git', ['init', '-q', '--template=', dir], { encoding: 'utf8' })
      assert.equal(init.status, 0, init.stderr)
    }
    symlinkSync(repo, alias)
    const state = join(repo, '.git/bughunt/sample'), run = join(state, 'native/hunt-123')
    const installed = join(root, 'toolkit'), name = 'graphs/check/skills/sample/reader.mjs'
    const target = join(state, 'tree', name)
    for (const marker of ['spec/offering-capabilities.json', 'scripts/pandastack.mjs', name]) {
      put(join(installed, marker), '')
    }
    put(target, '')
    put(join(state, 'intake.json'), { repo, tree: join(state, 'tree') })
    mkdirSync(join(run, 'config/skills'), { recursive: true })
    symlinkSync(dirname(join(installed, name)), join(run, 'config/skills/sample'))
    mkdirSync(join(state, 'repro/F1'), { recursive: true })
    const review = 'a'.repeat(40)
    const inherited = [{ finding_id: 'F1', head: review, reproduction_artifact: { written: true, verdict: 'ERROR' } }]
    const outcome = { head: review, status: 'escalate', coverage: [], findings: inherited, history: [
      { node: 'run', kind: 'repro', finding: 'F1', verdict: 'ERROR' },
      { node: 'run', kind: 'repro', finding: 'F2', verdict: 'REPRODUCED' },
    ] }
    put(join(run, 'result.json'), { ...outcome, history: [...outcome.history,
      { node: 'run', kind: 'repro', finding: 'F3', verdict: 'ERROR' },
      { node: 'run', kind: 'repro', finding: 'F4', verdict: 'ERROR' },
    ] })
    const rates = join(state, 'native/hunt-124')
    put(join(rates, 'result.json'), { ...outcome, history: [{ node: 'hunt', error: 'no result' }] })
    const routine = join(installed, 'graphs/check/skills/sample/routine.md')
    const close = join(installed, 'graphs/check/skills/sample/close.md')
    for (const file of [routine, close]) put(file, '')
    for (let i = 1; i <= 100; i++) {
      const reads = [event('start', 'pwd', 0)]
      if (i <= 90) reads.push(event('routine', 'cat ' + routine, 0))
      if (i <= 89) reads.push(event('close', 'cat ' + close, 0))
      put(join(rates, String(i).padStart(3, '0') + '-repairer.jsonl'),
        reads.map(row => JSON.stringify(row)).join('\n') + '\n{"type":"turn.failed"}\n')
    }
    const unexpected = join(repo, 'unexpected-write')
    for (let i = 1; i <= 5; i++) {
      const read = i <= 3 ? 'sed -n 1p ../../native/hunt-123/config/skills/sample/reader.mjs' : 'cat ' + target
      const commands = [event('r', "/bin/bash -lc '" + read + "'", 0), event('r2', read, 0),
        event('n', "rg 'never found' ./code", 1), event('g', "grep 'never found' ./code", 1),
        event('x', 'cat missing', i <= 3 ? 2 : 0, 'PRIVATE_COMMAND_OUTPUT'),
        event('x', 'cat missing', null, '', 'item.started'), event('write', 'touch ' + unexpected, 0),
        event('u', 'wc -l README.md', null, '', 'item.started')]
      put(join(run, '00' + i + '-advisor.jsonl'), commands.map(row => JSON.stringify(row)).join('\n') +
        '\n' + (i === 1 ? '{\n' : '') + '{"type":"turn.failed"}\n')
    }
    const claude = join(second, '.git/bughunt/claude')
    put(join(claude, 'run.js'), '')
    put(join(claude, 'input.json'), '{}')
    const coverage = { lens: 'logic', provider: 'claude', status: 'covered' }
    const ledger = join(claude, 'ledger.json')
    put(ledger, { version: 1, key: 'claude', findings: [], status: 'done', target: { head: review },
      runs: [{ head: review, status: 'done' }], coverage: [coverage, coverage] })
    put(join(claude, 'result.json'), outcome)
    const store = join(root, 'papercuts.jsonl')
    const reports = [1, 2, 3].map(i => JSON.stringify({
      at: '2026-01-01T00:00:0' + i + 'Z', tool: 'fixture', signature: 'old',
      agent: i === 2 ? 'claude' : 'codex', tried: 'fixture scan', expected: 'ok',
      actual: 'Authorization: Bearer TestSecret12345\u001b[0m\nPRIVATE_SECOND_LINE', fix: 'describe error',
    }))
    const otherTool = JSON.stringify({ ...JSON.parse(reports[0]), tool: 'Fixture' })
    const bytes = '{\n' + [...reports, otherTool].join('\n') + '\n'
    put(store, bytes)
    chmodSync(store, 0o644)
    const call = (...args) => spawnSync(process.execPath, [cli, 'problems', ...args], {
      cwd: repo, encoding: 'utf8', timeout: 10000, env: { ...process.env, PANDASTACK_PAPERCUT_DIR: root },
    })
    const args = ['--repo', repo, '--repo', alias, '--repo', second, '--repo', join(root, 'absent')]
    const result = call(...args, '--json')
    assert.equal(result.status, 0, result.stderr)
    assert.doesNotMatch(result.stdout, /PRIVATE_|TestSecret12345|\\u001b/)
    const { ranked, tooFewToTell, diagnostics, routineReads } = JSON.parse(result.stdout)
    assert.deepEqual(ranked.map(r => [r.kind, r.count]), [
      ['step-outcome', 100], ['step-outcome', 5], ['reproduction-error', 3], ['papercut', 3],
      ['harness-read', 89], ['harness-read', 3], ['command-failure', 3],
    ])
    assert.equal(routineReads, 1)
    assert.equal(ranked.some(row => row.name.includes('routine.md')), false)
    assert.equal(ranked.find(row => row.name.includes('close.md')).total, 100)
    const file = ranked.find(row => row.subject === name)
    assert.deepEqual([file.count, file.total, file.provider, file.step, file.subject], [3, 5, 'codex', 'advisor', name])
    const command = ranked.find(row => row.kind === 'command-failure')
    assert.deepEqual([command.count, command.total, command.unknown], [3, 30, 5])
    assert.match(command.name, /cat/)
    const reproductionErrors = [...ranked, ...tooFewToTell].filter(r => r.kind === 'reproduction-error')
    assert.deepEqual(reproductionErrors.map(r => [r.count, r.total]), [[3, 4], [1, 2]])
    assert.ok(reproductionErrors.every(r => existsSync(r.example.path)))
    const papercut = ranked.find(row => row.kind === 'papercut')
    assert.deepEqual([papercut.count, papercut.total, papercut.providers], [3, 3, ['claude', 'codex']])
    assert.equal(papercut.example.path, store)
    assert.equal(papercut.example.line, 4)
    assert.equal(papercut.example.text, 'Authorization: Bearer <redacted: credential>')
    assert.deepEqual(tooFewToTell.filter(r => r.kind === 'papercut').map(r => [r.step, r.count, r.total]), [['Fixture', 1, 1]])
    assert.ok(diagnostics.some(d => d.provider === 'claude' && d.total === null && d.message === 'no step records'))
    assert.ok(diagnostics.some(d => d.path === ledger && d.message === 'unreadable or unclassified record'))
    assert.ok(diagnostics.some(d => d.message === 'damaged protocol'))
    assert.ok(diagnostics.some(d => d.message.includes('unreadable papercut')))
    assert.ok(diagnostics.some(d => d.message.includes('hunt store')))
    assert.equal(readFileSync(store, 'utf8'), bytes)
    assert.equal(statSync(store).mode & 0o777, 0o644)
    assert.equal(existsSync(unexpected), false)
    const text = call(...args).stdout
    assert.match(text, /Work lost\nStep ended in 100 of 100 steps[^\n]*\n  \//)
    assert.match(text, /Work lost[\s\S]*Reported by agents[\s\S]*Detours[\s\S]*Failed commands[\s\S]*Too few to tell/)
    assert.match(text, /1 routine file-read group omitted.*90%/)
    assert.match(call('--help').stdout, /grep.*exit 1/)
    assert.equal(call('--repo').status, 1)
    assert.equal(call('--json', '--json').status, 1)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

await test('tests/problems.test.mjs — a history larger than the heap is still counted', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'problems-large-')))
  try {
    const init = spawnSync('git', ['init', '-q', '--template=', root], { encoding: 'utf8' })
    assert.equal(init.status, 0, init.stderr)
    const run = join(root, '.git/bughunt/sample/native/hunt-123'), files = 6, each = 500
    put(join(run, '../../intake.json'), { repo: root })
    for (let i = 1; i <= files; i++) {
      const lines = Array.from({ length: each }, (_, n) => JSON.stringify(event(`c${n}`, `node ${i}-${n}-${'x'.repeat(20_000)}`, 3)))
      put(join(run, `00${i}-skeptic.jsonl`), lines.join('\n') + '\n')
    }
    const result = spawnSync(process.execPath, ['--max-old-space-size=48', cli, 'problems', '--repo', root, '--json'],
      { encoding: 'utf8', env: { ...process.env, HOME: root, XDG_STATE_HOME: join(root, 'state') } })
    assert.equal(result.status, 0, result.stderr.slice(-300))
    const row = JSON.parse(result.stdout).ranked.find(entry => entry.kind === 'command-failure')
    assert.deepEqual([row.name, row.count, row.total], ['node exited 3', files * each, files * each])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await test('tests/problems.test.mjs — a declined step counts once, whatever else is saved about it', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'problems-declined-')))
  try {
    const init = spawnSync('git', ['init', '-q', '--template=', root], { encoding: 'utf8' })
    assert.equal(init.status, 0, init.stderr)
    const hunts = join(root, '.git/bughunt'), head = 'a'.repeat(40), started = Date.parse('2026-01-01T10:00:00Z')
    const runAt = (minutes, fields) => ({ head, at: new Date(started + minutes * 60_000).toISOString(), duration_s: 60, status: 'done', ...fields })
    const row = (lens, provider) => ({ lens, status: 'covered', provider })
    const ledger = (runs, coverage, fields) => ({ version: 1, key: 'sample', findings: [], status: 'done', target: { head }, runs, coverage, ...fields })
    const gap = { lens: 'security', status: 'not_covered', declinedBy: 'codex' }
    const steps = (state, minutes, logs, fields) => {
      const dir = join(state, `native/hunt-${started + (minutes - 1) * 60_000}`)
      put(join(dir, 'result.json'), { head, status: 'done', coverage: [], findings: [], history: [], ...fields })
      for (const [id, event] of Object.entries(logs)) put(join(dir, id + '.jsonl'), JSON.stringify(event) + '\n')
    }
    const declined = { type: 'error', message: 'This content was flagged for possible cybersecurity risk.' }
    const labels = ['hunt: security', 'reproduce: F1']
    const first = runAt(1, { declined: labels }), again = runAt(30)
    // Hunted, hunted again at the same commit (which sets the first ledger aside, twice when it was stopped once), then filled by the other provider.
    const save = (state, kept) => {
      for (const copy of ['ledger-1.json', 'ledger-2.json']) put(join(state, copy), ledger([first], [row('logic', 'codex'), gap]))
      put(join(state, 'ledger.json'), ledger([first, again], [row('logic', 'codex'), gap]))
      const fill = { lenses: ['security'], provider: 'claude' }
      put(join(state, `fills/${head}-claude/ledger.json`), ledger([runAt(50, { fill })], [row('security', 'claude')], { fill }))
      if (!kept) return
      steps(state, 1, { '002-hunter': declined, '003-reproducer': declined, '004-skeptic': { type: 'turn.failed' } }, { declined: labels })
      steps(state, 30, { '002-hunter': { type: 'turn.failed' } })
    }
    const problems = () => {
      const result = spawnSync(process.execPath, [cli, 'problems', '--repo', root, '--json'],
        { encoding: 'utf8', env: { ...process.env, PANDASTACK_PAPERCUT_DIR: root } })
      assert.equal(result.status, 0, result.stderr)
      assert.doesNotMatch(result.stdout, /refus|receipt|resolved|clear/i)
      const { ranked, tooFewToTell, diagnostics } = JSON.parse(result.stdout)
      const rows = [...ranked, ...tooFewToTell].filter(r => r.name === 'Step declined')
      for (const { example } of rows) assert.ok(existsSync(example.path), example.path)
      return { rows: rows.map(r => [r.provider, r.step, r.count]), totals: rows.map(r => r.total), gaps: diagnostics.map(d => d.message) }
    }
    const once = [['codex', 'reproducer', 1], ['codex', 'security', 1]]
    save(join(hunts, 'sample'), true)
    // What an older version kept beside the hunts says nothing new.
    put(join(root, '.git/native-hunt-refusal.json'), '{}')
    put(join(hunts, 'incidents/old.json'), '{}')
    const logged = problems()
    assert.deepEqual(logged.rows, once)
    assert.deepEqual(logged.totals, [1, 1])
    assert.equal(logged.gaps.some(message => message.includes('ledger')), false)

    const logs = join(hunts, `sample/native/hunt-${started}`)
    for (const id of ['002-hunter', '003-reproducer']) rmSync(join(logs, id + '.jsonl'))
    const lost = problems()
    assert.deepEqual([lost.rows, lost.totals], [once, [1, 1]])
    assert.ok(lost.gaps.includes('declined step without its log'))
    rmSync(join(logs, '004-skeptic.jsonl'))
    const allLost = problems()
    assert.deepEqual([allLost.rows, allLost.totals], [once, [null, null]])

    rmSync(join(hunts, 'sample'), { recursive: true })
    save(join(hunts, 'sample'), false)
    const listed = problems()
    assert.deepEqual(listed.rows, once)
    assert.deepEqual(listed.totals, [null, null])
    assert.ok(listed.gaps.includes('listed in the ledger, no step records'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await test('tests/problems.test.mjs — open steps are lost work only when their hunt ended', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'problems-open-')))
  const now = Date.now(), minute = 60_000, day = 24 * 60 * minute
  const owner = (pid, ago) => ({ pid, at: new Date(now - ago).toISOString() })
  const gone = spawnSync(process.execPath, ['-e', '']).pid
  const running = 'hunt still running, open steps not counted', unclear = 'hunt may still be running, open steps not counted'
  try {
    for (const [name, { lock, ago = minute, files = {} }, open, gap] of [
      ['a hunt that runs', { lock: owner(process.pid, 2 * minute) }, 0, running],
      ['a killed hunt', { lock: owner(gone, 2 * minute) }, 3],
      ['a hunt that ended without a result', {}, 3],
      ['an earlier hunt beside one that runs', { lock: owner(process.pid, minute), ago: 9 * minute }, 3],
      ['a lock older than any hunt', { lock: owner(process.pid, 2 * day), ago: 2 * day - minute }, 0, unclear],
      ['an old lock of a killed hunt', { lock: owner(gone, 2 * day), ago: 2 * day - minute }, 3],
      ['a hunt that is saving its result', { lock: owner(process.pid, 2 * minute), files: { 'result.json': '{' } }, 0, running],
      ['a hunt that saved its result', { lock: owner(process.pid, 2 * minute),
        files: { 'result.json': { head: 'a'.repeat(40), status: 'escalate', coverage: [], findings: [], history: [] } } }, 3],
      ['a lock without an owner', { lock: '' }, 0, unclear],
      ['a lock that names no process', { lock: owner(0, 2 * minute) }, 0, unclear],
      ['a lock without a time', { lock: { pid: process.pid } }, 0, unclear],
    ]) {
      const repo = join(root, name.replaceAll(' ', '-')), state = join(repo, '.git/bughunt/sample')
      assert.equal(spawnSync('git', ['init', '-q', '--template=', repo]).status, 0)
      const run = join(state, 'native/hunt-' + (now - ago))
      for (const id of ['002', '003', '004']) put(join(run, id + '-skeptic.jsonl'), '')
      put(join(run, '005-skeptic.jsonl'), { type: 'error', message: 'This content was flagged for possible cybersecurity risk.' })
      for (const [file, data] of Object.entries(files)) put(join(run, file), data)
      if (lock !== undefined) put(join(state, 'native.lock/owner.json'), lock)
      const result = spawnSync(process.execPath, [cli, 'problems', '--repo', repo, '--json'],
        { encoding: 'utf8', env: { ...process.env, PANDASTACK_PAPERCUT_DIR: root } })
      assert.equal(result.status, 0, result.stderr)
      const { ranked, tooFewToTell, diagnostics } = JSON.parse(result.stdout)
      const steps = [...ranked, ...tooFewToTell].filter(row => row.kind === 'step-outcome')
      assert.equal(steps.find(row => row.name === 'Step unknown')?.count ?? 0, open, name)
      // What is not known yet is said beside the total, or a rate of the known steps would look too high.
      const { count, total, unknown } = steps.find(row => row.name === 'Step declined')
      assert.deepEqual([count, total, unknown], open ? [1, 4, 0] : [1, 1, 3], name)
      assert.deepEqual(diagnostics.map(row => row.message).filter(message => /running/.test(message)), gap ? [gap] : [], name)
    }
    // A hunt has its folder before its first step.
    for (const [name, lock, gap] of [['just started', owner(process.pid, 2 * minute), running], ['killed at once', owner(gone, 2 * minute), 'unreadable or unclassified record']]) {
      const repo = join(root, name.replaceAll(' ', '-')), state = join(repo, '.git/bughunt/sample')
      assert.equal(spawnSync('git', ['init', '-q', '--template=', repo]).status, 0)
      mkdirSync(join(state, 'native/hunt-' + (now - minute)), { recursive: true })
      put(join(state, 'native.lock/owner.json'), lock)
      const result = spawnSync(process.execPath, [cli, 'problems', '--repo', repo, '--json'],
        { encoding: 'utf8', env: { ...process.env, PANDASTACK_PAPERCUT_DIR: root } })
      assert.deepEqual(JSON.parse(result.stdout).diagnostics.map(row => row.message), [gap], name)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await test('tests/problems.test.mjs — in a hunt that still runs only a decline or a saved result is final', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'problems-reconnect-')))
  const now = Date.now(), minute = 60_000
  const failed = { type: 'turn.failed', error: { message: 'stream disconnected' } }, done = { type: 'turn.completed', usage: {} }
  const leaf = (id, state) => ({ id, role: id.slice(4), label: id.endsWith('hunter') ? 'hunt: logic' : 'verify: F1', state })
  try {
    // One step per id. A provider logs `error` when it reconnects, and then goes on.
    const steps = {
      '002-skeptic': [{ type: 'error', message: 'Reconnecting... 1/5' }],
      '003-skeptic': [failed],
      '004-skeptic': [done],
      '005-skeptic': [{ type: 'error', message: 'Reconnecting... 1/5' }, done],
      '006-skeptic': [done],
      '007-skeptic': [{ type: 'error', message: 'This content was flagged for possible cybersecurity risk.' }],
      '008-skeptic': [],
      '009-hunter': [done],
      '010-hunter': [{ type: 'error', message: 'This content was flagged for possible cybersecurity risk.' }],
    }
    const states = ['active', 'failed', 'active', 'active', 'completed', 'blocked', 'failed', 'completed', 'blocked']
    for (const [name, status] of [['with a status', true], ['without a status', false]]) {
      for (const running of [true, false]) {
        const repo = join(root, name.replaceAll(' ', '-') + running), state = join(repo, '.git/bughunt/sample')
        const run = join(state, 'native/hunt-' + (now - minute))
        assert.equal(spawnSync('git', ['init', '-q', '--template=', repo]).status, 0)
        for (const [id, events] of Object.entries(steps)) put(join(run, id + '.jsonl'), events.map(value => JSON.stringify(value)).join('\n'))
        // 002 has not finished its turn. The hunter's result has no lens token, so it does not answer what was asked.
        for (const id of ['002', '006', '009']) {
          put(join(run, id + '.schema.json'), { type: 'object', required: ['verdict'], properties: { verdict: { type: 'string' } } })
          put(join(run, id + '.result.json'), { verdict: 'confirmed' })
        }
        if (status) put(join(run, 'status.json'), { version: 1, state: 'blocked', run: { id: 'hunt-' + (now - minute), head: 'a'.repeat(40) },
          leaves: Object.keys(steps).map((id, i) => leaf(id, states[i])) })
        if (running) put(join(state, 'native.lock/owner.json'), { pid: process.pid, at: new Date(now - 2 * minute).toISOString() })
        const result = spawnSync(process.execPath, [cli, 'problems', '--repo', repo, '--json'],
          { encoding: 'utf8', env: { ...process.env, PANDASTACK_PAPERCUT_DIR: root } })
        assert.equal(result.status, 0, result.stderr)
        const { ranked, tooFewToTell, diagnostics } = JSON.parse(result.stdout)
        const all = [...ranked, ...tooFewToTell].filter(row => row.kind === 'step-outcome')
        const rows = all.filter(row => row.step === 'skeptic')
        const hunters = all.filter(row => row.step !== 'skeptic').map(row => [row.name, row.total, row.unknown]).sort()
        assert.deepEqual(hunters, running ? [['Step declined', 1, 1]] : [['Step declined', 2, 0], ['Step unknown', 2, 0]], name)
        if (running) assert.ok(!diagnostics.some(row => /invalid step result/.test(row.message)), name)
        const names = rows.map(row => row.name).sort(), [{ total, unknown }] = rows
        if (running) assert.deepEqual([names, total, unknown], [['Step declined'], 2, 5], name)
        else assert.deepEqual([names, total, unknown], [['Step declined', 'Step ended', 'Step unknown'], 7, 0], name)
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await test('tests/problems.test.mjs — failed commands that cannot be read are one line, apart from the ranking', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'problems-unread-')))
  try {
    const repos = ['one', 'two'].map(name => join(root, name))
    for (const repo of repos) {
      assert.equal(spawnSync('git', ['init', '-q', '--template=', repo]).status, 0)
      put(join(repo, '.git/bughunt/sample/native/hunt-1/002-skeptic.jsonl'), [
        event('a', 'TOKEN=/very/secret $RUN', 1), event('b', 'TOKEN=/very/secret', 2), event('c', 'rg "$(cat words)"', 1),
        event('d', 'rg "$(cat words)"', 0), event('e', 'TOKEN=/very/secret npm test', 1), event('f', 'LC_ALL=C rg nothing', 1),
      ].map(value => JSON.stringify(value)).join('\n'))
    }
    const run = (...args) => {
      const result = spawnSync(process.execPath, [cli, 'problems', ...repos.flatMap(repo => ['--repo', repo]), ...args],
        { encoding: 'utf8', env: { ...process.env, PANDASTACK_PAPERCUT_DIR: root } })
      assert.equal(result.status, 0, result.stderr)
      assert.doesNotMatch(result.stdout, /secret|TOKEN/)
      return result.stdout
    }
    const { ranked, tooFewToTell, diagnostics } = JSON.parse(run('--json'))
    const rows = [...ranked, ...tooFewToTell].filter(row => row.kind === 'command-failure')
    assert.deepEqual(rows.map(row => [row.name, row.count, row.total, row.unknown]), [['npm exited 1', 2, 6, 6]])
    assert.deepEqual(diagnostics.filter(row => /command/.test(row.message)), [{
      path: join(repos[0], '.git/bughunt/sample/native/hunt-1/002-skeptic.jsonl'), message: 'command could not be read', count: 6, total: 8 }])
    assert.match(run(), /\nRecord gaps\n(?: .*\n)* {2}command could not be read \(6\/8\) — /)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

await test('tests/problems.test.mjs — a report that is cut short is an error, a reader that stops is not', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'problems-output-')))
  try {
    // Each absent repository adds one line. Together they are longer than what a pipe holds.
    const deep = join(root, ...Array.from({ length: 8 }, () => 'a'.repeat(200)))
    const args = [cli, 'problems', ...Array.from({ length: 60 }, (_, i) => ['--repo', join(deep, 'absent-' + i)]).flat(), '--json']
    const env = { ...process.env, PANDASTACK_PAPERCUT_DIR: root }
    const file = join(root, 'report.json')
    const shell = script => spawnSync('sh', ['-c', script, 'sh', process.execPath, ...args], { encoding: 'utf8', timeout: 20000, env: { ...env, REPORT: file } })
    const full = shell('exec "$@" > "$REPORT"')
    assert.equal(full.status, 0, full.stderr)
    const size = statSync(file).size
    assert.ok(size > 65536, `${size} bytes`)
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).diagnostics.length, 60)
    // One block is 512 or 1024 bytes, depending on the shell.
    const short = shell('ulimit -f 1 || exit 97; exec "$@" > "$REPORT"')
    assert.ok(statSync(file).size < size, 'the file size limit had no effect')
    assert.equal(short.status, 1)
    assert.match(short.stderr, /pandastack problems: could not write the report output/)
    const closed = shell('{ "$@"; echo "exit $?" >&2; } | head -c 1')
    assert.match(closed.stderr, /^exit 0$/m)
    // A pipe that does not block is full until its reader catches up.
    const hook = join(root, 'hook.mjs')
    writeFileSync(hook, `import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const write = fs.writeSync
let calls = 0
fs.writeSync = (fd, bytes, at, length) => {
  if (fd !== 1) return write(fd, bytes, at, length)
  if (++calls % 2) throw Object.assign(new Error('fixture pipe full'), { code: 'EAGAIN' })
  return write(fd, bytes, at, Math.min(length, 1000))
}
syncBuiltinESMExports()
`)
    const slow = spawnSync(process.execPath, ['--import', hook, ...args], { encoding: 'utf8', timeout: 20000, env })
    assert.deepEqual([slow.status, slow.stderr, JSON.parse(slow.stdout).diagnostics.length], [0, '', 60])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
