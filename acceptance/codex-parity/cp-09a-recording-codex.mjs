#!/usr/bin/env node
// CP-09a fixture (spec/contracts/codex-parity-cp-09.md): a stand-in `codex` that records what each
// launch received, fails the launches whose role is CP09_FAIL_ROLE (a hunt role, or autobuild's builder,
// probe or review), and otherwise behaves exactly like autobuild's
// fake codex (graphs/autobuild/tool/test-fixtures/fake-codex.mjs), which it runs unchanged.
// Only the listed env keys are recorded, never the whole environment.
import { spawnSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const FAKE = join(ROOT, 'graphs/autobuild/tool/test-fixtures/fake-codex.mjs')
const KEYS = ['AUTOBUILD_BACKEND', 'AUTOBUILD_ROLE', 'AUTOBUILD_ACTIVE', 'PANDASTACK_PROVIDER', 'PANDASTACK_HUNT_ROLE', 'PANDASTACK_HUNT_LABEL']

const readPid = file => { try { return readFileSync(file, 'utf8').trim() } catch { return null } }
const args = process.argv.slice(2)
const input = readFileSync(0, 'utf8')
const env = Object.fromEntries(KEYS.filter(key => key in process.env).map(key => [key, process.env[key]]))
const role = process.env.PANDASTACK_HUNT_ROLE ?? process.env.AUTOBUILD_ROLE ?? null
// CP-09e: the prompt as received, and whether the caller's tracking hook had written this process's pid
// file (CP09_PIDFILE names it) before the prompt arrived: stdin is written only after the hook runs.
const tracked = process.env.CP09_PIDFILE ? readPid(process.env.CP09_PIDFILE) === String(process.pid) : null
appendFileSync(process.env.CP09_RECORD, `${JSON.stringify({ role, label: process.env.PANDASTACK_HUNT_LABEL ?? null, args, env, threadId: 'CODEX_THREAD_ID' in process.env, input, tracked })}\n`)

if (role !== null && role === process.env.CP09_FAIL_ROLE) {
  console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'cp-09a fixture: this stage failed' } }))
  process.exit(1)
}
const ran = spawnSync(process.execPath, [FAKE, ...args], { input, env: process.env, stdio: ['pipe', 'inherit', 'inherit'] })
process.exit(ran.status ?? 1)
