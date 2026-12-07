// G4 (docs/roadmap/harness-gap-analysis.md): one reader for a Claude session's stream-json log, in core.
// autobuild's loop and /build-app's driver each had their own copy of readResult, the stderr tail and the
// "only error channels" verdict; they now share core/skills/native-runtime/claude-result.mjs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = process.env.PANDASTACK_CANDIDATE_ROOT || fileURLToPath(new URL('../../', import.meta.url))
const SELF = fileURLToPath(import.meta.url)
const { readClaudeResult, readTail, errorChannelVerdict } = await import(pathToFileURL(resolve(ROOT, 'core/skills/native-runtime/claude-result.mjs')))
const dir = () => mkdtempSync(join(realpathSync(tmpdir()), 'g4-result-'))
const line = value => JSON.stringify(value)

test('the last parsable result line wins; other lines and broken ones are skipped; no file is null', () => {
  const d = dir(), log = join(d, 'log.jsonl')
  assert.equal(readClaudeResult(join(d, 'missing')), null)
  // Read from the end: the broken line and the assistant line after the last result are both passed over.
  writeFileSync(log, [line({ type: 'result', subtype: 'success', n: 1 }), line({ type: 'result', subtype: 'error_max_turns', n: 2 }),
    line({ type: 'assistant', text: 'done' }), '{"type":"result", broken', ''].join('\n'))
  assert.deepEqual(readClaudeResult(log), { type: 'result', subtype: 'error_max_turns', n: 2 })
  writeFileSync(log, line({ type: 'assistant' }))
  assert.equal(readClaudeResult(log), null)
})

test('readTail keeps the last 20000 characters, and is empty for a missing file', () => {
  const d = dir(), file = join(d, 'err')
  assert.equal(readTail(join(d, 'missing')), '')
  writeFileSync(file, `${'a'.repeat(5)}${'b'.repeat(20000)}`)
  assert.equal(readTail(file), 'b'.repeat(20000))
})

test('the verdict reads only error channels: a successful result that talks about limits is normal', () => {
  const d = dir(), log = join(d, 'log.jsonl')
  writeFileSync(log, line({ type: 'result', subtype: 'success', is_error: false, result: "You've hit your usage limit" }))
  assert.equal(errorChannelVerdict({ result: readClaudeResult(log), stderrFile: `${log}.stderr` }).kind, 'normal')
  writeFileSync(log, line({ type: 'result', subtype: 'error_during_execution', is_error: true, result: "You've hit your usage limit" }))
  assert.equal(errorChannelVerdict({ result: readClaudeResult(log), stderrFile: `${log}.stderr` }).kind, 'usage_limit')
  writeFileSync(`${log}.stderr`, 'Invalid API key · Please run /login')
  assert.equal(errorChannelVerdict({ result: null, stderrFile: `${log}.stderr` }).kind, 'auth')
  assert.equal(errorChannelVerdict({ result: null, stopFailure: { error: 'rate_limit', error_details: "You've hit your usage limit" }, stderrFile: join(d, 'none') }).kind, 'usage_limit')
})

test('only core reads a Claude result line, tails a log, or judges a session from its error channels', () => {
  // A copy of the reader scans for the result line; a copy of the tail slices a whole file it just read; a copy
  // of the verdict computes "ended in error" itself. Quotes, spacing and optional chaining are all matched.
  const patterns = {
    reader: /includes\(\s*(['"`])"type"\s*:\s*"result"\1\s*\)/,
    tail: /readFileSync\([^)]*\)\.slice\(\s*-/,
    verdict: /is_error\s*\|\|\s*\w+\??\.subtype\s*!==\s*['"`]success['"`]/,
  }
  const found = { reader: [], tail: [], verdict: [] }
  const walk = d => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      if (['node_modules', '.git', 'test', 'tests', 'test-native', 'test-fixtures', 'fixtures'].includes(entry.name)) continue
      const path = join(d, entry.name)
      if (path === SELF) continue
      if (entry.isDirectory()) walk(path)
      else if (/\.(mjs|cjs|js)$/.test(entry.name)) {
        const text = readFileSync(path, 'utf8')
        for (const [kind, pattern] of Object.entries(patterns)) if (pattern.test(text)) found[kind].push(relative(ROOT, path))
      }
    }
  }
  for (const top of ['core', 'graphs', 'scripts', 'kit']) walk(join(ROOT, top))
  for (const list of Object.values(found)) list.sort()
  assert.deepEqual(found, {
    reader: ['core/skills/native-runtime/claude-result.mjs'],
    tail: ['core/skills/native-runtime/claude-result.mjs'],
    verdict: ['core/skills/native-runtime/limits.mjs'], // errorResult
  })
})

test('the guard patterns match the copies they look for, in every spelling, and not their lookalikes', () => {
  const reader = /includes\(\s*(['"`])"type"\s*:\s*"result"\1\s*\)/
  const tail = /readFileSync\([^)]*\)\.slice\(\s*-/
  const verdict = /is_error\s*\|\|\s*\w+\??\.subtype\s*!==\s*['"`]success['"`]/
  for (const copy of [`line.includes('"type":"result"')`, `l.includes( \`"type": "result"\` )`]) assert.match(copy, reader, copy)
  assert.doesNotMatch(`line.includes('"type":"results"')`, reader)
  assert.match(`readFileSync(f, 'utf8').slice(-20000)`, tail)
  assert.match(`readFileSync(f, "utf8").slice( -TAIL )`, tail)
  assert.doesNotMatch(`readFileSync(f, 'utf8').slice(0, 10)`, tail)
  for (const copy of [`r.is_error || r.subtype !== 'success'`, `r.is_error||r?.subtype!=="success"`]) assert.match(copy, verdict, copy)
  assert.doesNotMatch(`r.subtype === 'success' && !r.is_error`, verdict)
})
