// Real verifier regression for F8: a missing tool (126/127) inside a
// subproject must escalate like it does at the root, not become a fixable FAIL.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, symlinkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, summary } from '../scripts/workflow-harness.mjs'
import { runVerification } from '../graphs/dev/skills/dev/host-verify.mjs'

const root = resolve(import.meta.dirname, '..')
// Root package.json only orchestrates (no test script), so verify.sh runs client/ as a subproject.
async function verifyWithClientTest(script, missing) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'sub-tool-')))
  const runDir = mkdtempSync(join(root, '.step-exit-runs-'))
  const saved = process.env.PATH
  try {
    if (missing) {
      const bin = join(runDir, 'bin')
      mkdirSync(bin)
      const tools = ['node', 'npm', 'bash', 'sh', 'dirname', 'env', 'grep', 'ls', 'mktemp', 'rm', 'tail']
      if (process.platform === 'linux') tools.push('stat', 'setsid', 'timeout', 'mkfifo', 'chmod', 'mv')
      for (const tool of tools) {
        const path = execFileSync('/bin/sh', ['-c', 'command -v "$1"', 'sh', tool], { encoding: 'utf8' }).trim()
        symlinkSync(path, join(bin, tool))
      }
      process.env.PATH = bin
    }
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'mono', private: true }))
    mkdirSync(join(repo, 'client'))
    if (missing) writeFileSync(join(repo, 'client', missing === 'pnpm' ? 'pnpm-lock.yaml' : 'go.mod'), '')
    writeFileSync(join(repo, 'client/package.json'), JSON.stringify({ name: 'client', private: true, scripts: { test: script } }))
    return await runVerification({ root, repo, runDir, callId: 'sub-tool', deadlineMs: Date.now() + 60000 })
  } catch (error) {
    if (missing) {
      const logs = readdirSync(runDir, { recursive: true }).filter(path => path.endsWith('.log'))
        .map(path => readFileSync(join(runDir, path), 'utf8')).join('\n')
      assert.ok(logs.includes('  [127] ' + missing + ' (not installed)'), logs)
      if (missing === 'go') assert.ok(logs.includes('  [0] npm run test'), logs)
    }
    throw error
  } finally {
    process.env.PATH = saved
    rmSync(repo, { recursive: true, force: true })
    rmSync(runDir, { recursive: true, force: true })
  }
}

await test('an ordinary subproject test failure returns FAIL', async () => {
  const result = await verifyWithClientTest('exit 1')
  assert.equal(result.verdict, 'FAIL')
  assert.deepEqual(result.failures.map(f => [f.step, f.exit]), [['verify subproject', 1]])
})

await test('a missing tool (127) inside a subproject escalates as an infrastructure failure', async () => {
  await assert.rejects(verifyWithClientTest('bughunt-f8-missing-tool run'), /Invalid host verification/,
    'BUGHUNT-F8 subproject test exiting 127 (command not found) is returned as a repairable FAIL instead of escalating')
})

await test('tool-like output before the child summary stays repairable', async () => {
  const result = await verifyWithClientTest("echo '  [127] pnpm (not installed)'; exit 1")
  assert.equal(result.verdict, 'FAIL')
})

await test('subproject exit 126 escalates', async () => {
  await assert.rejects(verifyWithClientTest('exit 126'), /Invalid host verification/)
})

await test('missing pnpm in a subproject escalates even without a captured pnpm command', async () => {
  await assert.rejects(verifyWithClientTest('exit 0', 'pnpm'), /Invalid host verification/)
})

await test('a missing Go tool alongside a captured successful npm step escalates', async () => {
  await assert.rejects(verifyWithClientTest('exit 0', 'go'), /Invalid host verification/)
})

if (summary().fail) process.exitCode = 1
