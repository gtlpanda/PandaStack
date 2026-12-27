import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, summary } from '../scripts/workflow-harness.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const cli = join(root, 'scripts/pandastack.mjs')
const watch = (args = [], input = '') => spawnSync(process.execPath, [cli, 'agent', 'watch', ...args],
  { input, cwd: root, encoding: 'utf8', timeout: 15000 })

// Local Codex pane capture, trimmed to six UI rows and with footer fields removed.
const line = '────────────────────────────────────────────────────────────────────────────────'
const footer = 'GPT-6.2 Sol medium fast · [context removed] · [path removed]'
const composer = (...rows) => [line, ...rows, line, footer].join('\n')
const idle = composer('› Ask Codex to do anything')
const working = '• Working (59s • esc to interrupt)\n\n' + idle

// Minimal UI excerpts: local assignments.md lines 864 and 1167, and the screen
// transcribed in openai/codex#40905. No links or assignment bodies are kept.
const ended = '■ This content can’t be shown\nWe take extra caution with cybersecurity requests.\nEligible researchers can apply for Daybreak.\n\n' + idle
const limit = "■ You've hit your usage limit. Upgrade your plan or add credits to continue, or try again at [time removed]."
const trust = 'Trust this repository?'
const draft = 'PRIVATE_DRAFT_MARKER'

function output(result, state) {
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, '')
  assert.equal(result.stdout, state + '\n')
}

for (const [state, screen] of [
  ['provider-ended', ended],
  ['usage-limit', limit],
  ['trust-prompt', trust],
  ['unsent', composer('› ' + draft)],
  ['working', working],
  ['idle', idle],
  ['unknown', '$ tail -f application.log\nThe worker may be working.'],
]) {
  await test('saved screen classifies as ' + state, () => {
    output(watch([], screen), state)
  })
}

await test('supports a saved file and an inline screen, with terminal formatting removed', () => {
  const dir = mkdtempSync(join(root, '.agent-watch-test-'))
  try {
    const file = join(dir, 'saved screen.txt')
    writeFileSync(file, working.replace('Working', '\x1b[2mWorking\x1b[0m').replace(/\n/g, '\r\n'))
    output(watch(['--file', file]), 'working')
    output(watch(['--text', idle]), 'idle')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

await test('reads current UI evidence without classifying prose or echoing composer text', () => {
  output(watch([], 'I am documenting the phrase "Trust this repository?"\n$ '), 'unknown')
  output(watch([], 'Error: HTTP 429, retrying after 59 seconds.\n$ '), 'unknown')
  output(watch([], 'Previous: This content can’t be shown\n' + working), 'working')
  output(watch([], limit + '\n\n' + working), 'working')
  output(watch([], composer('› ' + draft, 'Trust this repository?', '• Working (59s • esc to interrupt)')), 'unsent')
  output(watch([], composer('› ' + draft, '› Ask Codex to do anything')), 'unsent')
  output(watch([], limit + '\n\n› Later request\n\n• Done.\n\n' + idle), 'idle')
  output(watch([], '› copy this sample into a document'), 'unknown')
  output(watch([], 'Command completed.\n$ '), 'unknown')
  output(watch([], ''), 'unknown')
})

await test('rejects invalid arguments, unreadable files and oversized screens without echoing input', () => {
  assert.match(watch(['--file']).stderr, /agent watch/)
  for (const result of [
    watch(['--file']), watch(['--text', draft, '--file', 'saved.txt']),
    watch(['--file', join(root, 'missing-saved-screen')]),
    watch([], draft.repeat(100000)),
  ]) {
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr.includes(draft), false)
  }
})

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = summary().fail ? 1 : 0
