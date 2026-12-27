import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const lines = readFileSync(0, 'utf8').split('\n')
const names = ['healthy', 'regression', 'base setup failure', 'C0 diagnostics']
assert.deepEqual(lines.filter(line => /^(not )?ok\b/.test(line)),
  names.map((name, i) => 'ok ' + (i + 1) + ' - fixture ' + name))
for (const [key, n] of Object.entries({ tests: 4, pass: 4, fail: 0, skipped: 0, cancelled: 0, todo: 0 })) {
  const prefix = '# ' + key + ' '
  assert.deepEqual(lines.filter(line => line.startsWith(prefix)), [prefix + n])
}
const reports = lines.filter(line => line.startsWith('# [{"mode":'))
assert.equal(reports.length, 1)
// A test's diagnostics follow its own result line. C0 is the last control, so its report ends at the plan line.
const at = lines.indexOf(reports[0])
assert.ok(lines.indexOf('ok 4 - fixture C0 diagnostics') < at && at < lines.indexOf('1..4'), 'browser report is not from C0')
// Node's TAP reporter escapes backslashes and hash signs in diagnostics.
const rows = JSON.parse(reports[0].slice(2).replace(/\\([\\#])/g, '$1'))
assert.deepEqual(rows.map(row => row.mode), ['healthy', 'missing', 'prefetch', 'redirect', 'expiry'])
for (const row of rows) {
  assert.match(row.version, /^151\./)
  assert.equal(row.sandbox, true)
}
