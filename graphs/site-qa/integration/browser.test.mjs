import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { stat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { run } from '../optional/site-qa/run.mjs'
import { validate, summarize } from '../optional/site-qa/plan.mjs'

const journey = { name: 'Save a note and reopen', path: '/', steps: [
  { action: 'click', selector: '#open' },
  { action: 'fill', selector: '#note', value: 'Test note' },
  { action: 'click', selector: '#save' },
  { action: 'reload' },
  { action: 'text', selector: '#result', value: 'Test note' }
] }
const plan = { environment: 'disposable', origin: 'http://127.0.0.1:4000', journeys: [journey] }

test('rejects off-site targets and journeys without an outcome', () => {
  for (const patch of [{ environment: 'live' }, { origin: 'https://example.com' },
    { journeys: [{ ...journey, path: '//example.com' }] },
    { journeys: [{ ...journey, steps: journey.steps.slice(0, 3) }] }])
    assert.throws(() => validate({ ...plan, ...patch }))
  assert.equal(summarize([]).status, 'partial')
  const hit = { status: 'passed', discovered: ['open'], exercised: ['open'] }
  assert.equal(summarize([hit, { ...hit, discovered: [], exercised: [] }]).status, 'partial')
  assert.equal(summarize([{ ...hit, signals: ['page-error'] }]).status, 'partial')
})

test('real Chromium catches lost edits, repeats the unchanged plan and flags gaps', async t => {
  let fixed = false, extra = '', result = 'result'
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html')
    res.end(`<!doctype html><button id="open" onclick="document.querySelector('section').hidden=false">Edit</button>
      <section hidden><input id="note"><button id="save" onclick="${fixed ? "localStorage.note=document.querySelector('#note').value" : 'void 0'}">Save</button></section>
      <p id="${result}"></p><script>document.querySelector('#${result}').textContent=localStorage.note || 'Empty'</script>${extra}`)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const local = { ...plan, origin: 'http://127.0.0.1:' + server.address().port }
  const discovery = await run({ ...local, mode: 'inventory', journeys: [{ name: 'Home', path: '/' }] })
  assert.equal(discovery.summary.status, 'partial')
  assert.equal(discovery.summary.discovered, 2)
  assert.equal(discovery.summary.exercised, 0)
  const before = await run(local, { timeout: 1200 })
  assert.equal(before.summary.status, 'failed')
  for (const row of before.rows) {
    assert.equal(row.at, 'text')
    assert.equal(row.completedSteps, 4)
    assert.equal(row.reason, 'mismatch')
    assert.ok((await stat(join(before.directory, row.screenshot))).size > 0)
  }
  result = 'renamed'
  assert.deepEqual((await run(local, { timeout: 1200 })).rows.map(row => row.reason), ['missing', 'missing'])
  result = 'result'
  fixed = true
  const after = await run(local)
  assert.equal(after.digest, before.digest)
  assert.equal(after.summary.status, 'plan-passed')
  assert.equal(after.summary.exercised, 6)
  assert.equal(after.summary.passed, 2)
  assert.ok(!(await readFile(join(after.directory, 'report.json'), 'utf8')).includes('Test note'))
  extra = '<button id="forgotten">Cancel</button><img src="https://example.invalid/icon">'
  const partial = await run(local)
  assert.equal(partial.summary.status, 'partial')
  assert.equal(partial.summary.untested.length, 2)
  assert.ok(partial.rows.every(row => row.signals.includes('external-request-blocked')))
  const stopped = await run(local, { budget: 0 })
  assert.equal(stopped.summary.status, 'partial')
  assert.equal(stopped.summary.passed, 0)
})
