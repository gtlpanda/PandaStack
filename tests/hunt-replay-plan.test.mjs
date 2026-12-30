// Exercise replay planning (options, limits, decline history) and paired scoring with synthetic records.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test as nodeTest } from 'node:test'
import { pathToFileURL } from 'node:url'
import { DECLINED_NOTE } from '../core/skills/findings/findings.mjs'
import { gitRead, planReplay, replayArgs, replayStateDir } from '../scripts/evals/hunt-replay-plan.mjs'
import { replayDecision } from '../scripts/evals/hunt-replay-decision.mjs'
import { test as workflowTest } from '../scripts/workflow-harness.mjs'

const direct = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
const test = direct ? nodeTest : workflowTest
const PATHS = ['--old', '.', '--new', '.', '--items', 'items.json', '--out', 'result']
const ARGS = [...PATHS, '--provider', 'codex', '--model', 'test-model', '--effort', 'high']
const KEY = 'branch-example'

const findingAt = (head, number, extra = {}) => ({ finding_id: `F${number}`, file_path: 'index.js', line_range: [1, 1],
  bug_category: 'logic', severity: 'MEDIUM', confidence: 90, title: 'Count missing', description: 'A sum is empty',
  failure_scenario: { trigger: 'Add one', path: 'sum', observable: 'The result is zero' }, expected_behavior: 'One',
  actual_behavior: 'Zero', evidence: [{ file: 'index.js', line: 1, quote: 'The count starts at zero' }],
  verification_status: 'reproduced', fix_status: 'none', head, history: [], test_results: [], ...extra })

// A repository with commits base, first, second (each on the one before) and a finished hunt of second.
function withHunt(fn) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hunt-plan-')))
  try {
    const repo = join(root, 'repo'), hunts = join(repo, '.git', 'bughunt')
    mkdirSync(repo)
    gitRead(repo, ['init', '-q'])
    const commit = name => {
      gitRead(repo, ['-c', 'user.name=Dev', '-c', 'user.email=dev@example.com', 'commit', '--allow-empty', '-qm', name])
      return gitRead(repo, ['rev-parse', 'HEAD'])
    }
    const base = commit('base'), first = commit('first'), second = commit('second')
    const save = (file, value) => {
      mkdirSync(join(hunts, file, '..'), { recursive: true })
      writeFileSync(join(hunts, file), JSON.stringify(value))
    }
    const ledger = { version: 1, key: KEY, target: { kind: 'branch', label: 'example', head: second, mergeBase: base },
      findings: Array.from({ length: 21 }, (_, index) => findingAt(second, index + 1)),
      coverage: [], status: 'done', runs: [{ head: second, status: 'done' }] }
    save(`${KEY}/ledger.json`, ledger)
    const options = { ...replayArgs(ARGS), old: repo, new: repo, out: join(root, 'result') }
    const item = (finding = 'F1', hunt = `${KEY}/ledger.json`) => ({ repo, hunt, finding })
    const plan = (rows, changes = {}) => planReplay({ ...options, ...changes }, rows, join(root, 'state'))
    return fn({ root, repo, hunts, base, first, second, ledger, save, item, plan, commit })
  } finally { rmSync(root, { recursive: true, force: true }) }
}

await test('reads the options and refuses malformed ones', () => {
  const options = replayArgs(ARGS)
  assert.deepEqual([options.run, options.maxSteps, options.target], [false, 40, null])
  assert.equal(replayArgs([...ARGS, '--run', '--target', 'opened:lib/read.js']).run, true)
  for (const bad of [null, 2, '', {}, [null], [3], ['run']]) assert.throws(() => replayArgs(bad), /Expected replay options/)
  assert.throws(() => replayArgs([]), /Missing required options: --old, --new, --items, --out/)
  assert.throws(() => replayArgs([...ARGS, '--limit', '3']), /unknown option --limit/)
  assert.throws(() => replayArgs([...ARGS, '--target', '--run']), /--target needs a value/)
  assert.throws(() => replayArgs([...ARGS, '--effort', 'low']), /duplicate --effort/)
  for (const bad of ['declines', 'opened:', 'opened:a b', 'settled']) {
    assert.throws(() => replayArgs([...ARGS, '--target', bad]), /is not a supported target/)
  }
  for (const bad of ['1.5', '0', '-1', 'many']) assert.throws(() => replayArgs([...ARGS, '--max-steps', bad]), /positive integer/)
})

await test('keeps provider, model and effort per version and refuses a difference', () => {
  const same = { provider: 'codex', model: 'test-model', effort: 'high' }
  assert.deepEqual(replayArgs(ARGS).arms, { old: same, new: same })
  const each = ['--old-provider', 'other', '--new-provider', 'other', '--old-model', 'm', '--new-model', 'm', '--effort', 'low']
  assert.deepEqual(replayArgs([...PATHS, ...each]).arms.new, { provider: 'other', model: 'm', effort: 'low' })
  for (const key of ['provider', 'model', 'effort']) {
    assert.throws(() => replayArgs([...ARGS, `--new-${key}`, 'another']), new RegExp(`same ${key}: old has .*, new has another`))
  }
  assert.throws(() => replayArgs([...PATHS, '--provider', 'codex', '--effort', 'high', '--old-model', 'm']),
    /new version needs a valid --model/)
  assert.throws(() => replayArgs([...PATHS, '--provider', 'codex', '--effort', 'high', '--model', 'a b']), /valid --model/)
})

await test('keeps holds in one place for the user, whatever the output folder is', () => {
  assert.equal(replayStateDir({ XDG_STATE_HOME: '/state' }), '/state/pandastack/hunt-replay')
  assert.equal(replayStateDir({ PANDASTACK_HUNT_REPLAY_STATE: '/own' }), '/own')
  assert.match(replayStateDir({ XDG_STATE_HOME: 'relative' }), /\.local\/state\/pandastack\/hunt-replay$/)
})

await test('limits steps over both versions and refuses malformed or repeated items', () => withHunt(({ plan, item, ledger, save, second }) => {
  const all = ledger.findings.map(({ finding_id }) => item(finding_id))
  assert.equal(plan(all.slice(0, 20)).steps, 40)
  assert.throws(() => plan(all), /42 model steps exceeds the limit of 40/)
  assert.throws(() => plan(all.slice(0, 2), { maxSteps: 3 }), /4 model steps exceeds the limit of 3/)
  assert.throws(() => plan([item(), item()]), /duplicate finding/)
  save(`${KEY}/fills/one/ledger.json`, { ...ledger, findings: [findingAt(second, 1, { title: 'Another defect' })] })
  assert.equal(plan([item(), item('F1', `${KEY}/fills/one/ledger.json`)]).steps, 4)
  for (const bad of [null, 1, '', {}, []]) assert.throws(() => plan(bad), /nonempty array/)
  for (const bad of [null, 1, { ...item(), finding: [] }, { ...item(), repo: 3 }, item('F0'), item('F1', '../ledger.json'),
    item('F1', `${KEY}/../x/ledger.json`), item('F1', `${KEY}/native/result.json`)]) {
    assert.throws(() => plan([bad]), /item 1 needs a repo, a saved hunt and a finding ID/)
  }
}))

await test('accepts only confirmed findings of a finished hunt at its own commit', () => withHunt(({ plan, item, ledger, save, first, second }) => {
  const refused = /must name a confirmed finding of a finished hunt/
  assert.throws(() => plan([item('F99')]), refused)
  for (const change of [{ head: first }, { stale: true }, { verification_status: 'refuted' }, { verification_status: 'candidate' }]) {
    save(`${KEY}/ledger.json`, { ...ledger, findings: [findingAt(second, 1, change)] })
    assert.throws(() => plan([item()]), refused, JSON.stringify(change))
  }
  for (const change of [{ status: 'escalate' }, { runs: [{ head: second, status: 'escalate' }] }, { runs: [{ head: first, status: 'done' }] }]) {
    save(`${KEY}/ledger.json`, { ...ledger, ...change })
    assert.throws(() => plan([item()]), refused, JSON.stringify(change))
  }
}))

await test('an earlier run of the hunt can be replayed at the commit it hunted', () => withHunt(({ plan, item, save, base, first }) => {
  const run = { status: 'done', head: first, mergeBase: base, findings: [findingAt(first, 1)] }
  const hunt = `${KEY}/native/hunt-1/result.json`
  save(hunt, run)
  const [planned] = plan([item('F1', hunt)]).items
  assert.deepEqual([planned.skip, planned.target.head, planned.target.mergeBase], [null, first, base])
  save(hunt, { ...run, status: 'escalate' })
  assert.throws(() => plan([item('F1', hunt)]), /finished hunt/)
  for (const change of [{ head: 'main' }, { mergeBase: 'main' }]) {
    save(hunt, { ...run, ...change })
    assert.throws(() => plan([item('F1', hunt)]), /no valid commits/)
  }
}))

await test('skips every hunt with a decline in its records, by either provider, archived, on a finding or unreadable', () =>
  withHunt(({ plan, item, ledger, save, hunts, repo, base, first, second, commit }) => {
    const skipOf = () => plan([item()]).items[0].skip
    const other = declined => ({ ...ledger, key: 'other', findings: [], runs: [declined] })
    assert.equal(skipOf(), null)
    const cases = [
      ['an archived run of the same branch', `${KEY}/ledger-earlier.json`, { ...ledger, runs: [{ head: base, declined: ['reproduce: F21'] }] }],
      ['a fill of the same branch', `${KEY}/fills/x-claude/ledger.json`, { ...ledger, runs: [{ head: base, declined: ['hunt: errors'] }] }],
      ['another branch at the same commit', 'other/ledger.json', other({ head: second, declined: ['hunt: errors'] })],
      ['a decline by Claude', 'other/ledger.json', other({ head: second, declined: ['hunt: errors'], fill: { lenses: ['errors'], provider: 'claude' } })],
      ['a declined skeptic', 'other/ledger.json', other({ head: second, declined: ['skeptic: F3'] })],
      ['a declined repair', 'other/ledger.json', other({ head: second, declined: ['repair: F3 #1'] })],
      ['a declined reproduction', 'other/ledger.json', other({ head: second, declined: ['reproduce: F3'] })],
      ['another branch at a commit under this one', 'other/ledger.json', other({ head: first, declined: ['hunt: errors'] })],
    ]
    for (const [name, file, value] of cases) {
      save(file, value)
      assert.equal(skipOf(), 'recorded decline in hunt history', name)
      assert.equal(plan([item()]).steps, 0, name)
      rmSync(join(hunts, file))
    }
    save('other/ledger.json', other({ head: base, declined: ['hunt: errors'] }))
    assert.equal(skipOf(), null, 'a decline already in the base is not part of this change')
    save('other/ledger.json', other({ head: commit('later'), declined: ['hunt: errors'] }))
    assert.equal(skipOf(), null, 'a decline on later work is not part of this change')
    save('other/ledger.json', other({ head: second, declined: ['a step nobody knows'] }))
    assert.equal(skipOf(), 'uncertain refusal history', 'a decline it cannot place')
    save('other/ledger.json', null)
    assert.equal(skipOf(), 'uncertain refusal history', 'an unreadable ledger')
    rmSync(join(hunts, 'other'), { recursive: true })
    for (const [name, file, text] of [['its own ledger, set aside unread', join(hunts, KEY, 'ledger-unreadable-1.json'), '{'],
      ['a shallow repository', join(repo, '.git/shallow'), `${base}\n`], ['a grafted repository', join(repo, '.git/info/grafts'), '']]) {
      mkdirSync(join(file, '..'), { recursive: true })
      writeFileSync(file, text)
      assert.equal(skipOf(), 'uncertain refusal history', name)
      rmSync(file)
      assert.equal(skipOf(), null, name)
    }
    for (const mark of [{ reason: DECLINED_NOTE }, { reason: 'provider declined', declinedBy: 'codex' }]) {
      save(`${KEY}/ledger.json`, { ...ledger, findings: [ledger.findings[0], findingAt(second, 2, { reproduction_artifact: { written: false, ...mark } })] })
      assert.equal(skipOf(), 'recorded decline on a finding')
    }
  }))

await test('skips what an earlier replay left held, and names a hold it cannot read', () => withHunt(({ root, repo, base, first, second, plan, item }) => {
  const { branchKey } = plan([item()]).items[0], elsewhere = 'a'.repeat(40)
  const holds = join(root, 'state', 'holds')
  mkdirSync(holds, { recursive: true })
  const hold = value => writeFileSync(join(holds, 'one.json'), JSON.stringify(value))
  hold({ branchKey, head: elsewhere, status: 'declined' })
  assert.equal(plan([item('F2')]).items[0].skip, 'declined replay in history')
  hold({ branchKey: 'x', head: second, status: 'pending' })
  assert.equal(plan([item('F2')]).items[0].skip, 'unconfirmed replay in history')
  // Another branch's declined commit that this hunt builds on is held too. One already in its merge-base is not.
  hold({ branchKey: 'x', head: first, status: 'declined' })
  assert.equal(plan([item()]).items[0].skip, 'declined replay in history')
  for (const head of [base, elsewhere]) {
    hold({ branchKey: 'x', head, status: 'declined' })
    assert.equal(plan([item()]).items[0].skip, null)
  }
  // A commit of a repository with longer or shorter names is another repository's. One that Git cannot place is held.
  hold({ branchKey: 'x', head: 'a'.repeat(first.length === 40 ? 64 : 40), status: 'declined' })
  assert.equal(plan([item()]).items[0].skip, null)
  hold({ branchKey: 'x', head: gitRead(repo, ['rev-parse', 'HEAD^{tree}']), status: 'pending' })
  assert.match(plan([item()]).items[0].skip, /^Git cannot tell whether .*one\.json holds this commit$/)
  // A damaged hold: what is left of it, or its name, says what it holds.
  const damaged = (name, text, skip, stray = []) => {
    rmSync(holds, { recursive: true })
    mkdirSync(holds)
    writeFileSync(join(holds, name), text)
    const { items, strayHolds } = plan([item()])
    assert.deepEqual([items[0].skip, strayHolds], [skip && `held by ${join(holds, name)}, which cannot be read`, stray], `${name} ${text}`)
  }
  for (const text of ['', '{"branchKey":', 'null', '7', '{"status":"fine"}']) {
    damaged(`${branchKey}-${elsewhere}.json`, text, true)
    damaged(`x-${first}.json`, text, true)
    damaged(`x-${elsewhere}.json`, text, null)
    damaged('one.json', text, null, [join(holds, 'one.json')])
  }
  damaged('one.json', JSON.stringify({ branchKey, status: 'fine' }), true)
  damaged('one.json', JSON.stringify({ head: first }), true)
  damaged('one.json', JSON.stringify({ branchKey: 'x', head: elsewhere, status: 'constructor' }), null)
}))

await test('writes nothing, reports uncommitted versions, and keeps output outside every source', () => withHunt(({ root, repo, plan, item }) => {
  assert.equal(plan([item()]).versions.new.dirty, false)
  writeFileSync(join(repo, 'extra.txt'), 'x')
  assert.equal(plan([item()]).versions.new.dirty, true)
  symlinkSync(repo, join(root, 'link'))
  gitRead(repo, ['worktree', 'add', '-q', '--detach', join(root, 'linked')])
  assert.throws(() => plan([{ ...item(), repo: join(root, 'linked') }], { old: join(root, 'linked'), new: join(root, 'linked'), out: join(repo, 'out') }),
    /outside the source repositories/)
  const before = readdirSync(join(repo, '.git')).sort()
  for (const out of [join(repo, 'out'), join(repo, '.git', 'a', 'b'), join(root, 'link', 'out')]) {
    assert.throws(() => plan([item()], { out }), /outside the source repositories/)
  }
  assert.deepEqual(readdirSync(join(repo, '.git')).sort(), before)
  assert.deepEqual([existsSync(join(root, 'result')), existsSync(join(root, 'state'))], [false, false])
}))

const arm = (settled, opened, tokens = 5) => ({ finished: true, declined: false, settled, opened, tokens })
const pairsOf = (count, old, next) => Array.from({ length: count }, (_, i) => ({ old: old(i), new: next(i) }))

await test('scores a target with an exact two-sided sign test', () => {
  const decide = (oldOnly, newOnly) => replayDecision(pairsOf(20, i => arm(true, i < oldOnly),
    i => arm(true, i >= oldOnly && i < oldOnly + newOnly)), 'opened:evidence.mjs')
  assert.deepEqual([decide(7, 0).p, decide(7, 0).decision], [0.015625, 'eligibleForReview'])
  assert.deepEqual([decide(6, 0).p, decide(6, 0).decision], [0.03125, 'eligibleForReview'])
  assert.deepEqual([decide(5, 0).p, decide(5, 0).decision], [0.0625, 'inconclusive'])
  assert.deepEqual([decide(8, 1).p, decide(8, 1).decision], [0.0390625, 'eligibleForReview'])
  assert.deepEqual([decide(1, 8).p, decide(1, 8).decision], [0.0390625, 'inconclusive'])
  assert.deepEqual([decide(3, 3).p, decide(0, 0).p], [1, 1])
  const cheaper = pairsOf(15, () => arm(true, false, 9), () => arm(true, false, 4))
  assert.equal(replayDecision(cheaper, 'tokens').decision, 'eligibleForReview')
  assert.equal(replayDecision(cheaper, null).decision, 'inconclusive')
  cheaper[0].new.tokens = null
  assert.equal(replayDecision(cheaper, 'tokens').decision, 'inconclusive')
})

await test('compares tokens only where both versions settled the finding, and needs 15 such pairs', () => {
  const cheaper = (count, oldSettled, newSettled) => pairsOf(count, () => arm(oldSettled, false, 9), () => arm(newSettled, false, 4))
  const tokens = pairs => { const { decision, pairs: complete, targetPairs } = replayDecision(pairs, 'tokens'); return [decision, complete, targetPairs] }
  assert.deepEqual(tokens(cheaper(40, false, false)), ['inconclusive', 40, 0], 'cheap, and settles nothing')
  const both = cheaper(15, true, true)
  assert.deepEqual(tokens([...both, ...cheaper(5, false, false)]), ['eligibleForReview', 20, 15])
  assert.deepEqual(tokens([...both.slice(1), ...cheaper(26, false, false)]), ['inconclusive', 40, 14])
  // A finding only one version settled is no token pair either, whichever version that is.
  assert.deepEqual(tokens([...both.slice(1), ...cheaper(6, false, true)]), ['inconclusive', 20, 14])
  assert.deepEqual(tokens([...both, ...cheaper(1, true, false)]), ['reject', 16, 15])
  const unknown = { old: arm(true, false, 9), new: arm(true, false, null) }
  assert.deepEqual(tokens([...both, unknown]), ['inconclusive', 16, 15])
  // The other target measures how a step works, so it counts every complete pair.
  assert.equal(replayDecision(pairsOf(15, () => arm(false, true), () => arm(false, false)), 'opened:evidence.mjs').decision, 'eligibleForReview')
})

await test('counts only pairs where both versions finished, neither was declined and both were checked', () => {
  const pairs = pairsOf(15, () => arm(true, true), () => arm(true, false))
  const decide = change => replayDecision([{ old: { ...pairs[0].old }, new: { ...pairs[0].new, ...change } }, ...pairs.slice(1)],
    'opened:evidence.mjs')
  assert.equal(decide({}).decision, 'eligibleForReview')
  for (const change of [{ declined: true }, { finished: false }, { settled: null }]) {
    const result = decide(change)
    assert.deepEqual([result.decision, result.pairs, result.losses], ['inconclusive', 14, 0], JSON.stringify(change))
  }
  assert.deepEqual([decide({ settled: false }).decision, decide({ settled: false }).losses], ['reject', 1])
  const even = pairs.map((pair, i) => i === 0 ? { ...pair, new: arm(false, false) } : i === 1 ? { ...pair, old: arm(false, true) } : pair)
  assert.equal(replayDecision(even, 'opened:evidence.mjs').decision, 'eligibleForReview')
})
