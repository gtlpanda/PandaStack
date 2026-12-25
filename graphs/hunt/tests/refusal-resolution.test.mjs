import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import nodeTest from 'node:test'
import { test as workflowTest } from '../../../scripts/workflow-harness.mjs'
import { safeGit } from '../skills/bughunt/git-env.mjs'
import { nativeArtifactHash, publishNativeRefusal, publishAdditionalNativeRefusal } from '../skills/bughunt/native-status.mjs'
import { refusalInventory, selectIncident, resolveIncident } from '../skills/bughunt/refusal-resolution.mjs'

const test = import.meta.main ? nodeTest : workflowTest
const reason = 'Owner reviewed the saved incident'
function fixture(work) {
  const repo = mkdtempSync(join(realpathSync(tmpdir()), 'decision-'))
  try {
    assert.ok(safeGit(repo, ['init', '-q']).ok)
    const common = join(repo, '.git'), dir = join(common, 'native-resolutions')
    const file = join(common, 'native-hunt-refusal.json')
    const seed = id => ({
      common, runDir: join(common, 'bughunt/fixture/native', id),
      intake: { target: { kind: 'branch', label: id, base: 'main', head: 'a'.repeat(40) } },
      leaf: { role: 'hunter', label: 'fixture', id: '001-hunter' },
      protocol: { path: 'bughunt/fixture/native/' + id + '/001-hunter.jsonl', sha256: 'b'.repeat(64), bytes: 1, event: 'error', line: 1 },
    })
    publishNativeRefusal(seed('first'))
    const bytes = readFileSync(file), id = nativeArtifactHash(bytes)
    return work({ repo, common, dir, file, id, bytes, seed, archive: join(dir, id + '.receipt'), decision: join(dir, id + '.json') })
  } finally { rmSync(repo, { recursive: true, force: true }) }
}

await test('resolution preserves the exact primary and additional receipts independently', () => fixture(f => {
  const extra = publishAdditionalNativeRefusal(f.seed('second'))
  const second = join(f.common, 'native-hunt-refusal-' + extra.digest + '.json')
  const saved = readFileSync(second)
  assert.deepEqual(refusalInventory(f.common).map(x => x.decision), [null, null])
  const d = resolveIncident(f.repo, f.id.slice(0, 12).toUpperCase(), reason)
  assert.equal(d.digest, f.id)
  assert.ok(d.actor)
  assert.equal(d.reason, reason)
  assert.equal(new Date(d.at).toISOString(), d.at)
  assert.deepEqual(readFileSync(f.file), f.bytes)
  assert.deepEqual(readFileSync(f.archive), f.bytes)
  assert.deepEqual(refusalInventory(f.common).map(x => x.decision), [d, null])
  assert.throws(() => resolveIncident(f.repo, f.id, 'replace'), /already/)
  resolveIncident(f.repo, extra.digest, reason)
  assert.deepEqual(readFileSync(second), saved)
  assert.deepEqual(readFileSync(join(f.dir, extra.digest + '.receipt')), saved)
  assert.deepEqual(refusalInventory(f.common)[0].decision, d)
}))

await test('invalid, missing and ambiguous selections, bad reasons and held locks cannot decide', () => fixture(f => {
  assert.throws(() => selectIncident([{ digest: 'abcdef1' }, { digest: 'abcdef2' }], 'abcdef'), /ambiguous/)
  for (const id of ['..', 'a', 'z'.repeat(64), f.id + 'a', 'f'.repeat(64)]) assert.throws(() => resolveIncident(f.repo, id, reason))
  for (const value of [undefined, '', '  ', 'x\ny', 'x'.repeat(5000)]) assert.throws(() => resolveIncident(f.repo, f.id, value))
  const lock = join(f.common, 'native-hunt.lock')
  mkdirSync(lock)
  writeFileSync(join(lock, 'owner'), 'other')
  assert.throws(() => resolveIncident(f.repo, f.id, reason), /lock/)
  assert.equal(readFileSync(join(lock, 'owner'), 'utf8'), 'other')
  assert.equal(refusalInventory(f.common)[0].decision, null)
}))

await test('damaged, copied, incomplete or redirected decisions never clear a stop', () => {
  for (const fault of ['receipt', 'archive', 'decision', 'orphan', 'missing archive', 'link', 'corrupt']) fixture(f => {
    if (fault === 'corrupt') writeFileSync(f.file, '{')
    else if (fault === 'link') symlinkSync(f.common, f.dir)
    else {
      resolveIncident(f.repo, f.id, reason)
      if (fault === 'receipt') writeFileSync(f.file, Buffer.concat([f.bytes, Buffer.from(' ')]))
      if (fault === 'archive') writeFileSync(f.archive, '{}')
      if (fault === 'decision') writeFileSync(f.decision, readFileSync(f.decision, 'utf8').replace(reason, 'edited'))
      if (fault === 'orphan') writeFileSync(join(f.dir, 'f'.repeat(64) + '.json'), readFileSync(f.decision))
      if (fault === 'missing archive') rmSync(f.archive)
    }
    assert.throws(() => refusalInventory(f.common), { code: 'REFUSAL_STATE_INVALID' }, fault)
    assert.throws(() => resolveIncident(f.repo, f.id, reason), undefined, fault)
  })
})

await test('an interrupted archive has no effect until a matching owner decision is committed', () => fixture(f => {
  mkdirSync(f.dir)
  writeFileSync(f.archive, f.bytes)
  assert.equal(refusalInventory(f.common)[0].decision, null)
  assert.equal(resolveIncident(f.repo, f.id, reason).digest, f.id)
  assert.deepEqual(readFileSync(f.archive), f.bytes)
}))

await test('only writer staging names are ignored without deleting anything', () => fixture(f => {
  const extra = publishAdditionalNativeRefusal(f.seed('second'))
  resolveIncident(f.repo, f.id, reason)
  const tmp = join(f.dir, '.native-status-8d8c6df8-7326-45ac-b62f-871f94267265.tmp')
  writeFileSync(tmp, 'unused staging bytes')
  assert.equal(refusalInventory(f.common)[0].decision.digest, f.id)
  assert.equal(resolveIncident(f.repo, extra.digest, reason).digest, extra.digest)
  assert.equal(readFileSync(tmp, 'utf8'), 'unused staging bytes')
  writeFileSync(join(f.dir, '.native-status-unknown.tmp'), '')
  assert.throws(() => refusalInventory(f.common), { code: 'REFUSAL_STATE_INVALID' })
}))

await test('resolution CLI returns its committed record without a second inventory scan', async () => {
  const { refusalMain } = await import('../skills/bughunt/refusal-cli.mjs')
  const { default: fs } = await import('node:fs')
  const { syncBuiltinESMExports } = await import('node:module')
  fixture(f => {
    publishAdditionalNativeRefusal(f.seed('second'))
    const read = fs.readdirSync, log = console.log
    let output
    try {
      fs.readdirSync = (dir, ...args) => {
        if (dir === f.common && fs.existsSync(f.decision)) throw Object.assign(new Error('unrelated read'), { code: 'EIO' })
        return read(dir, ...args)
      }
      syncBuiltinESMExports()
      console.log = line => { output = line }
      assert.equal(refusalMain(['resolve', f.id, '--repo', f.repo, '--reason', reason]), 0)
    } finally { console.log = log; fs.readdirSync = read; syncBuiltinESMExports() }
    assert.deepEqual(JSON.parse(output).decision, JSON.parse(readFileSync(f.decision)))
  })
})

await test('owner reasons reject Unicode line breaks before publishing', () => fixture(f => {
  for (const sep of ['\u2028', '\u2029', '\u0085']) {
    assert.throws(() => resolveIncident(f.repo, f.id, 'first' + sep + 'second'), /single-line/)
  }
  assert.equal(refusalInventory(f.common)[0].decision, null)
}))
