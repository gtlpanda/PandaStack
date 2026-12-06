// CP-09d acceptance (spec/contracts/codex-parity-cp-09.md): one wait loop after a usage limit or a failed
// login, in core, with the probe supplied by the caller. A provider refusal ends the wait at once.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = process.env.PANDASTACK_CANDIDATE_ROOT || fileURLToPath(new URL('../../', import.meta.url))
const SELF = fileURLToPath(import.meta.url)
const { waitUntilAvailable } = await import(pathToFileURL(resolve(ROOT, 'core/skills/native-runtime/limits.mjs')))

const OK = { code: 0, result: { subtype: 'success', is_error: false } }
const LIMITED = message => ({ code: 1, result: { subtype: 'error_during_execution', is_error: true, result: message } })
// The shape readCodexResult gives a refused session (core/skills/native-runtime/codex-result.mjs).
const REFUSED = { code: 1, result: { subtype: 'error_during_execution', is_error: true, result: 'Provider declined this work; automatic retry is blocked.', providerRefusal: { kind: 'provider_refusal', retryable: false, event: 'turn.failed', line: 1 } } }

// A scripted probe and a sleep that records instead of waiting.
function harness(replies, options = {}) {
  const probes = [], sleeps = [], logs = []
  const wait = waitUntilAvailable({
    probe: async () => { probes.push(1); return replies.shift() ?? OK },
    probeEveryMinutes: 5, maxWaitHours: 2, marginMinutes: 0,
    sleepMs: async ms => { sleeps.push(ms) }, log: line => logs.push(line), ...options,
  })
  return { wait, probes, sleeps, logs }
}

test('a probe that works again ends the wait as available', async () => {
  const h = harness([LIMITED("You've hit your usage limit. Try again later."), OK])
  const waited = await h.wait
  assert.deepEqual([waited.ok, waited.refused], [true, false])
  assert.equal(h.probes.length, 2)
  assert.deepEqual(h.sleeps, [300_000, 300_000], 'one probe interval before each probe')
  assert.match(h.logs.at(0), /^usage limit: reset time unknown; probing again in 5 min$/)
  assert.match(h.logs.at(-1), /^usage limit: available again; resuming$/)
})

test('a provider refusal ends the wait at once and is never probed again', async () => {
  const h = harness([REFUSED, OK])
  const waited = await h.wait
  assert.deepEqual([waited.ok, waited.refused], [false, true])
  assert.equal(h.probes.length, 1)
  assert.match(h.logs.at(-1), /provider_refusal\/nonretryable/)
})

test('a probe that reports a reset time within the cap waits until then and ends as available', async () => {
  const h = harness([LIMITED("You've hit your usage limit · resets in 30 minutes")])
  const waited = await h.wait
  assert.equal(waited.ok, true)
  assert.equal(h.probes.length, 1)
  assert.equal(h.sleeps.length, 2)
  assert.ok(Math.abs(h.sleeps[1] - 30 * 60_000) < 5_000, `waited ${h.sleeps[1]} ms`)
  assert.match(h.logs.at(-1), /the probe reports a reset at .*; waiting until /)
})

test('stopped() before a probe ends the wait without probing', async () => {
  let calls = 0
  const h = harness([OK], { stopped: () => ++calls > 1 })
  const waited = await h.wait
  assert.deepEqual([waited.ok, waited.refused], [false, false])
  assert.equal(h.probes.length, 0)
})

test('stopped() before the wait starts: no probe and no interval slept', async () => {
  const h = harness([OK], { stopped: () => true })
  const waited = await h.wait
  assert.deepEqual([waited.ok, waited.refused], [false, false])
  assert.deepEqual([h.probes.length, h.sleeps.length, h.logs.length], [0, 0, 0])
})

test('no wait budget left: not available, nothing probed', async () => {
  const h = harness([OK], { maxWaitHours: 0 })
  const waited = await h.wait
  assert.deepEqual([waited.ok, waited.refused], [false, false])
  assert.equal(h.probes.length, 0)
})

test('a failed login waits with its own wording', async () => {
  const h = harness([OK], { reason: 'authentication' })
  assert.equal((await h.wait).ok, true)
  assert.match(h.logs.at(0), /^authentication: probing again in 5 min$/)
  assert.match(h.logs.at(-1), /^authentication: available again; resuming$/)
})

test('only core probes in a loop: autobuild and /build-app supply their probe to it', () => {
  // The loop's own log line marks a probing loop; each caller keeps only its probe command.
  const found = []
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', '.git', 'test', 'tests', 'test-native', 'test-fixtures'].includes(entry.name)) continue
      const path = join(dir, entry.name)
      if (path === SELF) continue
      if (entry.isDirectory()) walk(path)
      else if (/\.(mjs|cjs|js)$/.test(entry.name) && /probing again in/.test(readFileSync(path, 'utf8'))) found.push(relative(ROOT, path))
    }
  }
  for (const top of ['core', 'graphs', 'scripts', 'kit']) walk(join(ROOT, top))
  assert.deepEqual(found, ['core/skills/native-runtime/limits.mjs'])
  const defines = /\bfunction\s*\*?\s*waitUntilAvailable\s*\(|\b(?:const|let|var)\s+waitUntilAvailable\s*=/
  const definers = []
  const scan = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', '.git'].includes(entry.name)) continue
      const path = join(dir, entry.name)
      if (path === SELF) continue
      if (entry.isDirectory()) scan(path)
      else if (/\.(mjs|cjs|js)$/.test(entry.name) && defines.test(readFileSync(path, 'utf8'))) definers.push(relative(ROOT, path))
    }
  }
  for (const top of ['core', 'graphs', 'scripts', 'acceptance', 'tests', 'kit']) scan(join(ROOT, top))
  assert.deepEqual(definers, ['core/skills/native-runtime/limits.mjs'])
})
