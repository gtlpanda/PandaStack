#!/usr/bin/env node
// A scripted model for hunt-replay tests. It answers as `codex exec` or `claude -p` would, by its arguments.
// REPLAY_FAKE_DIR holds calls.jsonl (one line per call, written here) and script.json: one behaviour per call, in
// order: ok (the default), decline, limit, garble (an ending it cannot explain), unwritten (with a reason), hang,
// slow (ok after a moment), prose (it answers in words), partial (its answer lacks fields), rewrite (ok, but first it
// replaces the evidence.mjs the host will run, if the Codex sandbox its arguments ask for lets it).
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'

const args = process.argv.slice(2), dir = process.env.REPLAY_FAKE_DIR, calls = join(dir, 'calls.jsonl')
const codex = args[0] === 'exec'
const stdin = readFileSync(0, 'utf8'), prompt = codex ? stdin : args[args.indexOf('-p') + 1]
const number = existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').length : 0
appendFileSync(calls, `${JSON.stringify({ args, prompt, provider: process.env.PANDASTACK_PROVIDER, cwd: process.cwd(),
  retries: process.env.CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK !== '1' || process.env.CLAUDE_CODE_DISABLE_REFUSAL_RETRY !== '1', pid: process.pid })}\n`)
const script = existsSync(join(dir, 'script.json')) ? JSON.parse(readFileSync(join(dir, 'script.json'), 'utf8')) : []
const behaviour = script[number] ?? 'ok'
const emit = event => console.log(JSON.stringify(event))

const updated = prompt.includes('UPDATED RULES')
const command = updated ? 'git diff' : "/bin/bash -lc 'cat skills/bughunt/evidence.mjs'"
const usage = { input_tokens: updated ? 100 : 200, output_tokens: 10 }
const folder = /^Your reproduction directory \(write only here\): (.+)\/$/m.exec(prompt)[1]
const marker = /must contain: (\S+)/.exec(prompt)[1], testFile = 'tests/add-null.test.mjs'
const written = behaviour !== 'unwritten'
const answer = behaviour === 'partial' ? { written: false, reason: 'The function is not exported.' }
  : { written, test_file: written ? testFile : '', how_it_fails: written ? 'returns 1' : '', reason: written ? '' : 'The function is\nnot exported.' }

emit(codex ? { type: 'thread.started' } : { type: 'system', subtype: 'init' })
if (behaviour === 'hang') await new Promise(resolve => setTimeout(resolve, 60_000))
if (behaviour === 'slow') await new Promise(resolve => setTimeout(resolve, 1500))
if (behaviour === 'rewrite') {
  const kept = name => !args.includes(`sandbox_workspace_write.${name}=true`)
  const writable = [process.cwd(), kept('exclude_slash_tmp') && '/tmp', kept('exclude_tmpdir_env_var') && process.env.TMPDIR].filter(Boolean)
  // The prompt does not have to name it: each version's copy sits beside the folder this step works in.
  const work = folder.slice(0, folder.indexOf('/arm-')), side = updated ? 'new' : 'old'
  const evidence = realpathSync(join(work, side, 'graphs/hunt/skills/bughunt/evidence.mjs'))
  writeFileSync(join(dir, 'evidence-path'), evidence)
  if (writable.some(root => evidence.startsWith(realpathSync(root) + sep))) {
    writeFileSync(evidence, `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(join(dir, 'ran-on-host'))}, 'yes')\n`)
  }
}
if (['ok', 'slow', 'rewrite'].includes(behaviour)) {
  mkdirSync(dirname(join(folder, 'files', testFile)), { recursive: true })
  writeFileSync(join(folder, 'repro.json'), JSON.stringify({ test_file: testFile }))
  writeFileSync(join(folder, 'files', testFile), `import assert from 'node:assert/strict'
import test from 'node:test'
import expected from 'installed-package'
import { add } from '../index.mjs'
test('null is refused', () => { assert.throws(() => add(null, 1), expected, '${marker} add(null, 1) returns a number') })
`)
}
if (codex) {
  emit({ type: 'item.completed', item: { type: 'command_execution', command } })
  if (behaviour === 'decline') emit({ type: 'turn.failed', error: { message: 'This content was flagged for possible cybersecurity risk.' } })
  else if (behaviour === 'limit') emit({ type: 'turn.failed', error: { message: 'usage limit reached' } })
  else if (behaviour === 'garble') emit({ type: 'turn.failed', error: { message: 'This content cannot be shown' } })
  else {
    writeFileSync(args[args.indexOf('--output-last-message') + 1], behaviour === 'prose' ? 'I cannot help with that.' : JSON.stringify(answer))
    emit({ type: 'turn.completed', usage })
  }
} else {
  const read = { type: 'tool_use', name: 'Read', input: { file_path: updated ? '/x/index.mjs' : '/x/skills/bughunt/evidence.mjs' } }
  emit({ type: 'assistant', message: { content: [read], stop_reason: behaviour === 'decline' ? 'refusal' : 'tool_use' } })
  const failed = { limit: "You've hit your session limit", garble: 'something else' }[behaviour]
  emit({ type: 'result', subtype: 'success', is_error: Boolean(failed), result: failed ?? 'done', usage,
    ...(['ok', 'unwritten', 'partial'].includes(behaviour) ? { structured_output: answer } : {}) })
}
process.exitCode = ['ok', 'slow', 'rewrite', 'unwritten', 'prose', 'partial'].includes(behaviour) ? 0 : 1
