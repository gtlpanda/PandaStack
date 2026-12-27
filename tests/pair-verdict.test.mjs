// Exercise the QA verdict for a reported build compared with main.
import assert from 'node:assert/strict'
import { test as nodeTest } from 'node:test'
import { pathToFileURL } from 'node:url'
import { pairVerdict } from '../graphs/qa/tool/pair-verdict.mjs'
import { test as workflowTest } from '../scripts/workflow-harness.mjs'

const direct = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url
const test = direct ? nodeTest : workflowTest
const pass = Object.freeze({ status: 'pass' })
const fail = Object.freeze({ status: 'fail' })
const invalid = reason => ({ status: 'invalid', reason })

function inconclusive(input, reason) {
  const result = pairVerdict(input)
  assert.equal(result.verdict, 'INCONCLUSIVE')
  assert.equal(result.reason, reason)
  assert.match(result.summary, /inconclusive/i)
  assert.ok(result.summary.endsWith('Deployment not checked.'))
}

for (const [reported, main, verdict, summary] of [
  [fail, pass, 'FIXED_ON_MAIN', /same symptom no longer appears on main/i],
  [fail, fail, 'PERSISTS', /symptom persists on main/i],
  [pass, pass, 'UNREPRODUCED', /not reproduced on either build/i],
  [pass, fail, 'REGRESSION_ON_MAIN', /passes on the reported build.*fails on main.*triage.*separately/i]
]) {
  await test(`reports ${verdict} for ${reported.status}/${main.status}`, () => {
    const input = Object.freeze({ reported, main })
    const result = pairVerdict(input)
    assert.equal(result.verdict, verdict)
    assert.equal(result.reason, null)
    assert.match(result.summary, summary)
    assert.ok(result.summary.endsWith('Deployment not checked.'))
    assert.notEqual(result, pairVerdict(input))
    assert.deepEqual(input, { reported: { status: reported.status }, main: { status: main.status } })
  })
}

await test('names invalid sides in reported-build then main order', () => {
  const crash = Object.freeze(invalid('fixture did not start'))
  const timeout = Object.freeze(invalid('timed out'))
  inconclusive(Object.freeze({ reported: crash, main: pass }), 'reported build: fixture did not start')
  inconclusive({ reported: fail, main: timeout }, 'main: timed out')
  inconclusive({ reported: crash, main: timeout }, 'reported build: fixture did not start; main: timed out')
})

await test('treats absent input and undefined or null sides as missing', () => {
  const both = 'reported build: missing; main: missing'
  assert.equal(pairVerdict().reason, both)
  inconclusive(null, both)
  for (const missing of [undefined, null]) {
    inconclusive({ reported: missing, main: pass }, 'reported build: missing')
    inconclusive({ reported: fail, main: missing }, 'main: missing')
  }
  inconclusive({ main: invalid('timed out') }, 'reported build: missing; main: timed out')
})

await test('rejects malformed sides and every status besides pass, fail and invalid', () => {
  for (const side of [5, 'pass', [], Object.assign([], pass)]) {
    inconclusive({ reported: pass, main: side }, 'main: malformed')
  }
  for (const status of [undefined, 'PASS', 'passed', '', true, null, 'constructor', '__proto__']) {
    inconclusive({ reported: { status }, main: pass }, 'reported build: unknown status')
  }
  inconclusive({ reported: {}, main: fail }, 'reported build: unknown status')
  inconclusive(Object.assign([], { reported: pass, main: fail }), 'reported build: malformed; main: malformed')
})

await test('reports an invalid side without a usable reason', () => {
  for (const reason of [undefined, '', '   ', 5, null, {}]) {
    inconclusive({ reported: pass, main: invalid(reason) }, 'main: no reason given')
  }
  inconclusive({ reported: invalid('  timed out  '), main: pass }, 'reported build:   timed out  ')
})

await test('unreadable inputs leave the other side available for diagnosis', () => {
  const throwRead = () => { throw new Error('unreadable fixture') }
  inconclusive({ get reported() { return throwRead() }, main: invalid('timed out') },
    'reported build: unreadable; main: timed out')
  inconclusive({ reported: { get status() { return throwRead() } }, main: pass }, 'reported build: unreadable')
  inconclusive({ reported: pass, main: { status: 'invalid', get reason() { return throwRead() } } },
    'main: unreadable')
  const { proxy, revoke } = Proxy.revocable({}, {})
  revoke()
  inconclusive({ reported: pass, main: proxy }, 'main: unreadable')
})
