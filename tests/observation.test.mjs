// Check that only complete, current two-viewport evidence yields a definite observation.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test as nodeTest } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { safeGit } from '../graphs/hunt/skills/bughunt/git-env.mjs'
import { journeyDigest, parseEnrollment, readEnrollmentAt } from '../graphs/qa/tool/journey.mjs'
import { classifyObservation as classify } from '../graphs/qa/tool/observation.mjs'
import { test as workflowTest } from '../scripts/workflow-harness.mjs'

const direct = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
const test = direct ? nodeTest : workflowTest
const now = 1040
const hash = bytes => createHash('sha256').update(bytes).digest('hex')

function fixture(status = 'passed') {
  const journey = { name: 'Save and reopen', path: '/', steps: [
    { action: 'fill', selector: '#note', value: 'Synthetic note' },
    { action: 'click', selector: '#save' }, { action: 'reload' },
    { action: 'text', selector: '#result', value: 'Synthetic note' }
  ] }
  const binding = {
    testId: 'note.persist.v1', fixtureId: 'notes-empty', revision: 'a'.repeat(40),
    journeyDigest: journeyDigest(journey), enrollmentDigest: 'b'.repeat(64),
    invocationId: 'qa-20261228T102030Z-01234567', resetId: 'reset-1',
    startedAtMs: 1000, budgetMs: 80, expiresAtMs: 1100
  }
  const { testId, fixtureId, revision, journeyDigest: digest, enrollmentDigest, ...window } = binding
  const enrollment = { testId, fixtureId, revision, digest, enrollmentDigest, journey, report: null,
    path: 'journeys/note.persist.v1.json' }
  const rows = [[1440, 900], [390, 844]].map(([width, height]) => ({
    name: journey.name, viewport: { width, height }, status, completedSteps: status === 'passed' ? 4 : 3,
    ...(status === 'passed' ? {} : { at: 'text' }), signals: [],
    discovered: [`${width}px / #save`], exercised: [`${width}px / #save`]
  }))
  return { expected: { enrollment, ...window }, payload: { schemaVersion: 1, binding, completedAtMs: 1030, rows } }
}

function capture(payload) {
  const bytes = Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload))
  return { bytes, sha256: hash(bytes) }
}

async function refusal(reason, mutate = () => {}, time = now) {
  const f = fixture()
  mutate(f)
  const result = await classify(f.expected, capture(f.payload), time)
  assert.equal(result.status, 'inconclusive', reason)
  assert.equal(result.reason, reason)
}

await test('imports and calls the classifier from a Node stdin module', () => {
  const classifier = new URL('../graphs/qa/tool/observation.mjs', import.meta.url)
  const child = spawnSync(process.execPath, ['--input-type=module', '-'], {
    cwd: new URL('.', classifier), encoding: 'utf8', timeout: 5000,
    input: `import { classifyObservation } from ${JSON.stringify(classifier.href)}\n` +
      'console.log(classifyObservation(null, null, 0).reason)\n'
  })
  assert.ifError(child.error)
  assert.equal(child.signal, null)
  assert.equal(child.status, 0, child.stderr)
  assert.equal(child.stdout.trim(), 'invalid-expected')
})

await test('reports the exact versioned saved observation for both viewport orders', async () => {
  const { expected, payload } = fixture()
  for (const rows of [payload.rows, payload.rows.toReversed()]) {
    const evidence = capture({ ...payload, rows })
    assert.deepEqual(await classify(expected, evidence, now), {
      schemaVersion: 1, status: 'passed', reason: null, binding: payload.binding,
      artifact: { sha256: evidence.sha256, completedAtMs: payload.completedAtMs }
    })
  }
})

await test('rejects an invalid enrollment test ID even when the capture has the same ID', () => {
  const { expected, payload } = fixture()
  assert.equal(classify(expected, capture(payload), now).status, 'passed')
  for (const testId of ['note.persist', 'note.persist.v0', 'Note.v1', 'note.v1x', 'note.v1\n', null, ['note.v1']]) {
    expected.enrollment.testId = payload.binding.testId = testId
    expected.enrollment.path = `journeys/${testId}.json`
    const { fixtureId, journey } = expected.enrollment
    assert.throws(() => parseEnrollment(JSON.stringify({ testId, fixtureId, journey })), /Invalid testId/)
    const result = classify(expected, capture(payload), now)
    assert.deepEqual([result.status, result.reason], ['inconclusive', 'invalid-expected'],
      'The request must carry a valid versioned enrollment test ID')
  }
})

await test('uses the complete read enrollment shape, including the report and path', async () => {
  const { expected, payload } = fixture()
  expected.enrollment.report = { notes: ['Reviewed', null] }
  assert.equal(classify(expected, capture(payload), now).status, 'passed')
  for (const report of ['report', [], 4, new Date(0), { notes: undefined }]) {
    await refusal('invalid-expected', f => { f.expected.enrollment.report = report })
  }
  for (const path of ['', null, '/note.persist.v1.json', '-dir/note.persist.v1.json',
    '../note.persist.v1.json', 'dir\\note.persist.v1.json', 'dir\0/note.persist.v1.json',
    './note.persist.v1.json', 'dir//note.persist.v1.json', 'note.persist.v1.json/', 'another.v1.json']) {
    await refusal('invalid-expected', f => { f.expected.enrollment.path = path })
  }
  await refusal('invalid-expected', f => { f.expected.enrollment.extra = true })
  await refusal('invalid-expected', f => { delete f.expected.enrollment.report })
})

await test('classifies a complete capture with the exact fixture ID read from the committed enrollment', () => {
  const { expected, payload } = fixture()
  const { testId, journey } = expected.enrollment
  const fixtureId = ' \t'
  const path = `${testId}.json`
  const repo = mkdtempSync(fileURLToPath(new URL('./.observation-', import.meta.url)))
  const git = (...args) => {
    const result = safeGit(repo, args)
    assert.ok(result.ok, result.error)
    return result.stdout.trim()
  }
  try {
    git('init', '-q', '--template=', '--object-format=sha1')
    // The deepest report the reader accepts must still classify.
    let report = {}
    for (let level = 1; level < 63; level++) report = { detail: report }
    writeFileSync(join(repo, path), JSON.stringify({ testId, fixtureId, journey, report }))
    git('add', '--', path)
    git('-c', 'user.name=Dev', '-c', 'user.email=dev@example.com', '-c', 'commit.gpgsign=false',
      'commit', '-qm', 'Enroll note journey')
    expected.enrollment = readEnrollmentAt(repo, git('rev-parse', 'HEAD'), path)
    assert.equal(expected.enrollment.fixtureId, fixtureId)
    const { revision, enrollmentDigest } = expected.enrollment
    Object.assign(payload.binding, { fixtureId, revision, enrollmentDigest })

    const observed = classify(expected, capture(payload), now)
    assert.deepEqual([observed.status, observed.reason, observed.binding?.fixtureId], ['passed', null, fixtureId])
    payload.binding.fixtureId = ' '
    assert.equal(classify(expected, capture(payload), now).reason, 'changed-journey')
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

await test('requires explicit final text or value mismatch on both widths to report loss', async () => {
  const { expected, payload } = fixture('mismatch')
  assert.equal((await classify(expected, capture(payload), now)).status, 'failed')
  expected.enrollment.journey.steps[3].action = 'value'
  payload.binding.journeyDigest = expected.enrollment.digest = journeyDigest(expected.enrollment.journey)
  payload.rows.forEach(row => { row.at = 'value' })
  assert.equal((await classify(expected, capture(payload), now)).status, 'failed')
  for (const patch of [{ status: 'failed' }, { at: 'visible' }, { completedSteps: 2 }, { completedSteps: 4 }]) {
    Object.assign(payload.rows[0], { status: 'mismatch', at: 'value', completedSteps: 3 }, patch)
    const result = await classify(expected, capture(payload), now)
    assert.deepEqual([result.status, result.reason], ['inconclusive', 'incomplete-run'])
  }
  expected.enrollment.journey.steps[3].action = 'visible'
  delete expected.enrollment.journey.steps[3].value
  payload.binding.journeyDigest = expected.enrollment.digest = journeyDigest(expected.enrollment.journey)
  payload.rows.forEach(row => Object.assign(row, { at: 'visible', completedSteps: 3 }))
  assert.equal((await classify(expected, capture(payload), now)).reason, 'incomplete-run')
})

await test('keeps raw final text and value failures at both viewports inconclusive', () => {
  for (const action of ['text', 'value']) {
    const { expected, payload } = fixture('failed')
    expected.enrollment.journey.steps.at(-1).action = action
    payload.binding.journeyDigest = expected.enrollment.digest = journeyDigest(expected.enrollment.journey)
    const rows = payload.rows.map(row => ({ ...row, at: action }))
    const withScreenshots = rows.map((row, index) => ({ ...row, screenshot: `failure-${index}.png` }))
    for (const evidenceRows of [withScreenshots, rows]) {
      const observed = classify(expected, capture({ ...payload, rows: evidenceRows }), now)
      assert.deepEqual([observed.status, observed.reason], ['inconclusive', 'incomplete-run'])
    }
  }
})

await test('flags partial and mixed evidence with exact reasons', async () => {
  for (const patch of [{ status: 'blocked' }, { status: 'review' }, { status: 'inventory' }, { status: 'failed' },
    { status: 'passed', at: 'text' }, { status: true }, { signals: ['budget'] }, { signals: null }, { signals: [3] },
    { signals: undefined }, { completedSteps: '4' }, { completedSteps: 3 }, { completedSteps: 5 }, { name: 'Other' }]) {
    await refusal('incomplete-run', f => Object.assign(f.payload.rows[0], patch))
  }
  await refusal('mixed-outcomes', f => Object.assign(f.payload.rows[1], fixture('mismatch').payload.rows[1]))
})

await test('declines missing, wrong-typed, malformed and ambiguous inputs', async () => {
  const { expected, payload } = fixture()
  const evidence = capture(payload)
  for (const value of [null, undefined, 0, '', [], {}, { ...expected, enrollment: [] }]) {
    const result = await classify(value, evidence, now)
    assert.deepEqual([result.status, result.reason, result.binding, result.artifact],
      ['inconclusive', 'invalid-expected', null, null])
  }
  for (const [input, reason] of [[null, 'missing-artifact'], [undefined, 'missing-artifact'],
    ['abc', 'invalid-artifact'], [3, 'invalid-artifact'], [[], 'invalid-artifact'], [{}, 'invalid-artifact'],
    [{ ...evidence, bytes: 'string' }, 'invalid-artifact'], [{ ...evidence, sha256: undefined }, 'invalid-artifact'],
    [{ ...evidence, sha256: evidence.sha256.toUpperCase() }, 'invalid-artifact']]) {
    const result = await classify(expected, input, now)
    assert.deepEqual([result.status, result.reason], ['inconclusive', reason])
  }
  const text = evidence.bytes.toString()
  const badUtf8 = Buffer.from(text.replace('1440px / #save', '1440px / #savX'))
  badUtf8[badUtf8.indexOf('savX') + 3] = 0xc0
  for (const bytes of [badUtf8, Buffer.from('\ufeff' + text), Buffer.from('{'), Buffer.from(text + '\n'),
    Buffer.from(text.replace('"schemaVersion":1', '"schemaVersion":2,"schemaVersion":1'))]) {
    assert.equal((await classify(expected, capture(bytes), now)).reason, 'invalid-artifact')
  }
  for (const patch of [{ schemaVersion: 2 }, { binding: null }, { binding: { ...payload.binding, extra: true } },
    { extra: true }]) {
    await refusal('invalid-artifact', f => Object.assign(f.payload, patch))
  }
})

await test('binds all identity fields to the independent host request', async () => {
  const altered = fixture().expected.enrollment.journey
  altered.steps[3].value = 'Altered assertion'
  for (const [key, value, reason] of [
    ['revision', 'c'.repeat(40), 'stale'], ['invocationId', 'qa-20261228T102031Z-01234567', 'wrong-invocation'],
    ['resetId', 'reset-2', 'wrong-reset'], ['journeyDigest', journeyDigest(altered), 'changed-journey'],
    ['enrollmentDigest', 'c'.repeat(64), 'changed-journey'], ['testId', 'other.v1', 'changed-journey'],
    ['fixtureId', 'notes-populated', 'changed-journey'], ['startedAtMs', 999, 'invalid-time'],
    ['expiresAtMs', 1200, 'invalid-time'], ['budgetMs', 0, 'budget']
  ]) await refusal(reason, f => { f.payload.binding[key] = value })
  for (const invalid of [{ revision: 'main' }, { digest: '0'.repeat(64) }, { enrollmentDigest: '' },
    { journey: altered }, { journey: [] }, { testId: 10 }, { fixtureId: '' }, { fixtureId: ['notes-empty'] }]) {
    await refusal('invalid-expected', f => Object.assign(f.expected.enrollment, invalid))
  }
  await refusal('invalid-expected', f => {
    const journey = f.expected.enrollment.journey
    Object.defineProperty(journey, 'name', { get: () => 'Save and reopen' })
  })
  await refusal('invalid-expected', f => {
    const { enrollment } = f.expected
    enrollment.journey.steps[0].action = 'unsupported'
    f.payload.binding.journeyDigest = enrollment.digest = journeyDigest(enrollment.journey)
  })
  for (const invalid of [{ invocationId: '../other' }, { invocationId: [fixture().expected.invocationId] },
    { resetId: ' ' }, { startedAtMs: -1 }, { expiresAtMs: '1100' }, { expiresAtMs: 1000 }]) {
    await refusal('invalid-expected', f => Object.assign(f.expected, invalid))
  }
})

await test('requires exactly two complete viewports and coverage on each', async () => {
  for (const change of [f => f.payload.rows.pop(), f => f.payload.rows.push(f.payload.rows[0]),
    f => { delete f.payload.rows[1] }, f => { f.payload.rows = null },
    f => { f.payload.rows[1] = f.payload.rows[0] }, f => { f.payload.rows[0].viewport.width = 1450 },
    f => { f.payload.rows[0].viewport.height = 899 }, f => { f.payload.rows[0].viewport = [1440, 900] },
    f => { f.payload.rows[0].viewport.extra = true }]) {
    await refusal('invalid-viewports', change)
  }
  for (const patch of [{ discovered: [] }, { exercised: [] }, { discovered: ['save', 'missed'] },
    { exercised: ['390px / #save'] }]) {
    await refusal('missed-control', f => Object.assign(f.payload.rows[0], patch))
  }
  for (const patch of [{ discovered: [null] }, { exercised: 'save' }, { exercised: [''] }, { unexpected: true }]) {
    await refusal('incomplete-run', f => Object.assign(f.payload.rows[0], patch))
  }
})

await test('enforces current times, exact bytes and execution budget', async () => {
  for (const budgetMs of [0, -1, 0.5, '80']) {
    const { expected, payload } = fixture()
    expected.budgetMs = payload.binding.budgetMs = budgetMs
    const result = await classify(expected, capture(payload), now)
    assert.deepEqual([result.status, result.reason, result.binding], ['inconclusive', 'budget', null])
  }
  await refusal('budget', f => { f.payload.completedAtMs = 1080 }, 1080)
  await refusal('expired-artifact', () => {}, 1100)
  for (const completedAtMs of [999, 1041, '1030', null]) {
    await refusal('invalid-time', f => { f.payload.completedAtMs = completedAtMs })
  }
  for (const time of [999, '1040', undefined]) {
    const { expected, payload } = fixture()
    assert.equal((await classify(expected, capture(payload), time)).reason, 'invalid-time')
  }
  const { expected, payload } = fixture()
  const evidence = capture(payload)
  evidence.bytes = Buffer.from(evidence.bytes.toString().replace('reset-1', 'reset-2'))
  const result = await classify(expected, evidence, now)
  assert.deepEqual([result.status, result.reason, result.artifact], ['inconclusive', 'altered-artifact', null])
})
