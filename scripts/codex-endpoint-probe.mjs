#!/usr/bin/env node
// G5.2 evidence probe (D138, docs/evidence/codex-endpoint-probe-2026-12-09.md). Runs one native Codex leaf on a named
// endpoint through the real path — createCodexResolveLeaf, createCodexProvider, the real `codex` binary — against a
// loopback fake Responses server, and prints what the server received. It records header names and only the
// Authorization scheme and length, never a credential value. No model is called and nothing leaves the machine.
//
//   node scripts/codex-endpoint-probe.mjs [/absolute/path/to/codex]
//
// The child gets HOME (so a saved Codex login is in reach) and a dummy OPENAI_API_KEY, to show neither is sent.
import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync, zstdDecompressSync } from 'node:zlib'
import { readAgentConfig } from './agent-config.mjs'
import { createCodexResolveLeaf } from '../core/skills/native-runtime/codex-selection.mjs'
import { createCodexProvider } from '../core/skills/native-runtime/codex-provider.mjs'
import { encodeOutputContract } from '../core/skills/native-runtime/schema.mjs'

const sse = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
function decode(headers, raw) {
  const encoding = headers['content-encoding']
  const bytes = encoding === 'zstd' ? zstdDecompressSync(raw) : encoding === 'gzip' ? gunzipSync(raw) : raw
  try { return JSON.parse(bytes.toString('utf8')) } catch { return null }
}

const requests = []
const server = createServer((req, res) => {
  const chunks = []
  req.on('data', chunk => chunks.push(chunk))
  req.on('end', () => {
    const body = decode(req.headers, Buffer.concat(chunks))
    const auth = req.headers.authorization
    requests.push({ method: req.method, path: req.url, headerNames: Object.keys(req.headers).sort(),
      authorization: auth === undefined ? 'absent' : `present (scheme ${String(auth).split(' ')[0]}, ${String(auth).length} chars)`,
      model: body?.model ?? null, effort: body?.reasoning?.effort ?? null, outputSchema: body?.text?.format?.type ?? null })
    if (req.method !== 'POST') { res.writeHead(404); res.end(); return }
    const message = { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: '{"verdict":"PASS"}', annotations: [] }] }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(sse('response.created', { response: { id: 'resp_1', object: 'response', status: 'in_progress', output: [] } }))
    res.write(sse('response.output_item.done', { output_index: 0, item: message }))
    res.end(sse('response.completed', { response: { id: 'resp_1', object: 'response', status: 'completed', output: [message],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }))
  })
})
await new Promise(done => server.listen(0, '127.0.0.1', done))
const work = realpathSync(mkdtempSync(join(tmpdir(), 'codex-endpoint-probe-')))
try {
  const codexBin = process.argv[2] ?? execFileSync('/usr/bin/which', ['codex'], { encoding: 'utf8' }).trim()
  // The shipped config plus one endpoint at the fake server, with its own models.
  const config = readAgentConfig()
  config.codex.endpoints = { probe: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    orchestrator: { model: 'probe-orchestrator' }, advisor: { model: 'probe-advisor', effort: 'high' },
    subagents: { model: 'probe-subagent', effort: 'medium' }, probe: { model: 'probe-probe' }, agentOverrides: {} } }
  const chosen = createCodexResolveLeaf(config, 'probe')({ workflowId: 'harness-repair', workflowPath: ['harness-repair'],
    agentType: 'reviewer', label: 'reviewer', phase: 'Review', requestedModel: 'sonnet', requestedEffort: 'high' })
  const provider = createCodexProvider({ codexBin, cwd: work, runDir: join(work, 'run'), skipGitRepoCheck: true, agentConfig: config,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, OPENAI_API_KEY: 'dummy-probe-value-not-a-key' } }) // allow-secret (a dummy, to show it is not sent)
  const schema = { type: 'object', properties: { verdict: { type: 'string', enum: ['PASS', 'FAIL'] } }, required: ['verdict'] }
  const envelope = await provider.runLeaf({ callId: 'nr-' + 'e'.repeat(64), workflowId: 'harness-repair', workflowPath: ['harness-repair'],
    agentType: 'reviewer', label: 'reviewer', phase: 'Review', requestedModel: 'sonnet', requestedEffort: 'high', invocationId: 'probe',
    prompt: 'Answer with the schema.', ...chosen, schema, wireSchema: encodeOutputContract(schema).wireSchema,
    deadlineMs: Date.now() + 90000, signal: new AbortController().signal })
  const codexVersion = execFileSync(codexBin, ['--version'], { encoding: 'utf8' }).trim()
  console.log(JSON.stringify({ codexVersion, selection: chosen.selection, outcome: envelope.outcome, code: envelope.code ?? null,
    wire: envelope.wire ?? null, receipt: envelope.receipt, requests }, null, 1))
} finally {
  server.close()
  server.closeAllConnections()
  rmSync(work, { recursive: true, force: true })
}
