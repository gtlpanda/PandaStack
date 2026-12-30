// Exercise journey enrollment validation, identity and committed Git reads.
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { safeGit } from '../graphs/hunt/skills/bughunt/git-env.mjs'
import { journeyDigest, parseEnrollment, planOf, readEnrollmentAt } from '../graphs/qa/tool/journey.mjs'

const enrollment = {
  testId: 'note.persist.v1',
  fixtureId: 'notes-empty',
  journey: {
    name: 'Save a note and reopen',
    path: '/',
    steps: [
      { action: 'fill', selector: '#note', value: 'Test note' },
      { action: 'click', selector: '#save' },
      { action: 'reload' },
      { action: 'text', selector: '#result', value: 'Test note' }
    ]
  }
}
const parse = data => parseEnrollment(JSON.stringify(data))
const origin = 'http://127.0.0.1:1'
const hash = text => createHash('sha256').update(text).digest('hex')
const path = 'journeys/note.persist.v1.json'

test('canonical identity includes every journey field and keeps array order', () => {
  const { journey } = parse(enrollment)
  const plan = planOf(journey, origin)
  assert.deepEqual(plan, { environment: 'disposable', origin, journeys: [journey] })
  const digest = journeyDigest(plan.journeys[0])
  assert.match(digest, /^[a-f0-9]{64}$/)
  assert.equal(digest, journeyDigest(planOf(journey, 'http://127.0.0.1:2').journeys[0]))
  const reordered = parseEnrollment(JSON.stringify(enrollment, (key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).reverse()) : value))
  assert.equal(digest, journeyDigest(reordered.journey))
  const { steps } = journey
  for (let index = 0; index < steps.length; index++) {
    const changed = steps.with(index, { action: 'visible', selector: '#note' })
    assert.notEqual(digest, journeyDigest({ ...journey, steps: changed }))
  }
  for (const varied of [
    { name: 'Reopen a saved note' },
    { path: '/notes' },
    { steps: [steps[1], steps[0], ...steps.slice(2)] },
    { steps: [{ ...steps[0], value: 'Another note' }, ...steps.slice(1)] },
    { steps: [steps[0], { ...steps[1], selector: '#submit' }, ...steps.slice(2)] },
    { steps: [...steps.slice(0, 2), ...steps.slice(3)] }
  ]) assert.notEqual(digest, journeyDigest({ ...journey, ...varied }))
})

test('unknown and action-specific keys are rejected by name', () => {
  assert.throws(() => parse({ ...enrollment, extraTop: true }), /extraTop/)
  assert.throws(() => parse({ ...enrollment, journey: { ...enrollment.journey, extraJourney: true } }), /extraJourney/)
  for (const [step, key] of [
    [{ action: 'click', selector: '#save', junk: 1 }, 'junk'],
    [{ action: 'reload', selector: '#save' }, 'selector'],
    [{ action: 'click', selector: '#save', value: '' }, 'value']
  ]) {
    const journey = { ...enrollment.journey, steps: [step, enrollment.journey.steps.at(-1)] }
    assert.throws(() => parse({ ...enrollment, journey }), new RegExp(key))
    assert.throws(() => planOf(journey, origin), new RegExp(key))
  }
  const steps = [
    { action: 'press', selector: '#note', value: 'Enter' },
    { action: 'select', selector: '#list', value: 'first' },
    { action: 'value', selector: '#note', value: '' }
  ]
  const journey = { ...enrollment.journey, steps }
  assert.deepEqual(parse({ ...enrollment, journey }).journey, journey)
})

test('identifiers and report follow the enrollment schema', () => {
  for (const testId of ['note.persist', 'note.persist.v0', 'Note.v1', 'note.v1x', 'note.v1\n', null]) {
    assert.throws(() => parse({ ...enrollment, testId }), /testId/)
  }
  assert.equal(parse({ ...enrollment, testId: 'note-1.2.v10' }).testId, 'note-1.2.v10')
  for (const fixtureId of [null, 5, '']) assert.throws(() => parse({ ...enrollment, fixtureId }), /fixtureId/)
  assert.equal(parse(enrollment).report, null)
  const report = { unknown: [null, { action: 7 }] }
  assert.deepEqual(parse({ ...enrollment, report }).report, report)
  for (const invalid of [null, [], 'report', 1]) assert.throws(() => parse({ ...enrollment, report: invalid }), /report/)
})

test('an enrollment nested deeper than an observation can carry is refused when it is read', () => {
  const nested = levels => { let report = {}; for (let i = 1; i < levels; i++) report = { detail: report }; return report }
  // The enrollment object is itself one of the 64 levels the classifier's copy allows.
  assert.deepEqual(parse({ ...enrollment, report: nested(63) }).report, nested(63))
  assert.throws(() => parse({ ...enrollment, report: nested(64) }), /too deep, too large/)
  assert.throws(() => parse({ ...enrollment, report: { note: 'x'.repeat(1024 * 1024) } }), /too deep, too large/)
  const withCount = count => JSON.stringify({ ...enrollment, report: { count: 0 } }).replace('"count":0', `"count":${count}`)
  assert.throws(() => parseEnrollment(withCount('1e309')), /number out of range/)
  assert.ok(Object.is(parseEnrollment(withCount('-0')).report.count, -0), 'a check never changes the value')
})

test('malformed enrollment, journey and steps produce named errors', () => {
  for (const text of ['null', '1', '[]', '""', '', '{', undefined, Buffer.from(JSON.stringify(enrollment))]) {
    assert.throws(() => parseEnrollment(text), /enrollment/)
  }
  for (const journey of [null, [], 2]) assert.throws(() => parse({ ...enrollment, journey }), /journey/)
  assert.throws(() => parse({ ...enrollment, journey: { ...enrollment.journey, steps: [null] } }), /steps/)
  const { journey } = enrollment
  for (const [change, key] of [
    [{ name: '' }, /name/],
    ...['//127.0.0.1:1/notes', '//other.test/x', '//[', '/\\127.0.0.1:1/notes', '/\t/127.0.0.1:1/notes']
      .map(path => [{ path }, /path/]),
    [{ steps: null }, /steps/],
    [{ steps: [] }, /steps/],
    [{ steps: [journey.steps[0]] }, /assertion/],
    [{ steps: [{ action: 'open' }, journey.steps.at(-1)] }, /action/]
  ]) {
    assert.throws(() => parse({ ...enrollment, journey: { ...journey, ...change } }), { name: 'Error', message: key })
    if ('path' in change) assert.throws(() => planOf({ ...journey, ...change }, origin), key)
  }
})

function repository(t, format = 'sha1') {
  const repo = mkdtempSync(fileURLToPath(new URL('./.journey-', import.meta.url)))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const git = (...args) => {
    const result = safeGit(repo, args)
    assert.ok(result.ok, result.error)
    return result.stdout.trim()
  }
  git('init', '-q', '--template=', '--object-format=' + format)
  mkdirSync(join(repo, 'journeys'))
  const write = (path, text) => writeFileSync(join(repo, path), text)
  const commit = () => {
    git('add', '--all')
    git('-c', 'user.name=Journey Test', '-c', 'user.email=journey@example.invalid', '-c', 'commit.gpgsign=false',
      'commit', '-qm', 'Fixture')
    return git('rev-parse', 'HEAD')
  }
  write(path, JSON.stringify(enrollment))
  return { repo, write, commit, git }
}

test('reads only the specified commit and returns its identity', t => {
  const { repo, write, commit } = repository(t)
  const old = commit()
  const data = { ...enrollment, fixtureId: 'notes-populated', report: { details: ['Café'] } }
  const text = JSON.stringify(data, null, 2) + '\n'
  write(path, text)
  write('untracked.v1.json', JSON.stringify({ ...enrollment, testId: 'untracked.v1' }))
  const expected = { ...parse(enrollment), revision: old, path,
    digest: journeyDigest(enrollment.journey), enrollmentDigest: hash(JSON.stringify(enrollment)) }
  assert.deepEqual(readEnrollmentAt(repo, old, path), expected)
  assert.throws(() => readEnrollmentAt(repo, old, 'untracked.v1.json'), /path/)
  const latest = commit()
  assert.deepEqual(readEnrollmentAt(repo, latest, path), {
    ...expected, ...data, revision: latest, enrollmentDigest: hash(text)
  })
  assert.deepEqual(readEnrollmentAt(repo, old, path), expected)
  write(path, Buffer.from(JSON.stringify(enrollment).replace('Test note', 'Café'), 'latin1'))
  assert.throws(() => readEnrollmentAt(repo, commit(), path), /UTF-8/i)
})

test('rejects file name mismatches, invalid paths, non-regular entries and non-commit revisions', t => {
  const { repo, write, commit, git } = repository(t)
  write('wrong.v1.json', JSON.stringify(enrollment))
  symlinkSync('wrong.v1.json', join(repo, 'link.v1.json'))
  const revision = commit()
  const hexRef = 'a'.repeat(64)
  git('update-ref', 'refs/heads/' + hexRef, revision)
  const tree = git('rev-parse', 'HEAD^{tree}')
  const blob = git('rev-parse', `HEAD:${path}`)
  const calls = observeGit(t)
  for (const invalid of [join(repo, path), '../note.v1.json', 'journeys/../note.v1.json', '-note.v1.json',
    'journeys\\note.v1.json', 'note\0.v1.json', '', null, true]) {
    assert.throws(() => readEnrollmentAt(repo, revision, invalid), { name: 'Error', message: /path/ })
  }
  for (const invalid of ['main', revision.slice(0, 12), revision.toUpperCase(), revision + '\n', null]) {
    assert.throws(() => readEnrollmentAt(repo, invalid, path), /revision/)
  }
  assert.deepEqual(calls, [])
  for (const invalid of ['journeys', 'journeys/', 'link.v1.json']) {
    assert.throws(() => readEnrollmentAt(repo, revision, invalid), /path/)
  }
  assert.throws(() => readEnrollmentAt(repo, revision, 'wrong.v1.json'), /testId/)
  for (const invalid of [hexRef, tree, blob, '0'.repeat(40), '0'.repeat(64)]) {
    assert.throws(() => readEnrollmentAt(repo, invalid, path), /revision/)
  }
})

test('accepts full SHA-256 commit IDs', t => {
  const { repo, commit } = repository(t, 'sha256')
  const revision = commit()
  assert.equal(revision.length, 64)
  assert.equal(readEnrollmentAt(repo, revision, path).revision, revision)
  assert.throws(() => readEnrollmentAt(repo, revision.slice(0, 40), path), /revision/)
})

test('accepts exactly 64 KiB and rejects larger blobs before reading their contents', t => {
  const { repo, write, commit } = repository(t)
  const json = JSON.stringify(enrollment)
  const limit = 64 * 1024
  write(path, json.padEnd(limit))
  const exact = commit()
  write(path, json.padEnd(limit + 1))
  const oversized = commit()
  assert.equal(readEnrollmentAt(repo, exact, path).testId, enrollment.testId)
  const calls = observeGit(t)
  assert.throws(() => readEnrollmentAt(repo, oversized, path), /size/)
  assert.deepEqual(calls.map(([command, option]) => [command, option]), [
    ['rev-parse', '--verify'], ['ls-tree', '-z'], ['cat-file', '-s']
  ])
})

function observeGit(t) {
  const calls = []
  const spawn = childProcess.spawnSync
  t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
    if (command === 'git') calls.push(args.slice(args.indexOf('--literal-pathspecs') + 1))
    return spawn(command, args, options)
  })
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  return calls
}
