// Contract: on Linux and macOS, cooperating processes in one user account
// and local network namespace use the same physical absolute lock name.
// Node alone holds a kernel lease until the last verifier/capture descriptor
// closes, including crashes and SIGKILL. No PID, heartbeat or marker cleanup.
// The name is reserved for this protocol. Switch callers together. The parent
// is private and trusted. Other accounts changing ACLs or directory entries,
// hostile code, mixed installations and remote coordination are out of scope.

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { lstatSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

function portFor(path) {
  const uid = process.getuid()
  if (resolve(path) !== path || dirname(path) === '/') throw Error('invalid lock name')
  for (let dir = dirname(path); dir !== '/'; dir = dirname(dir)) {
    const s = lstatSync(dir)
    if (!s.isDirectory() || (s.uid !== uid && s.uid !== 0) ||
        ((s.mode & 0o022) && !(s.mode & 0o1000)) ||
        (dir === dirname(path) && (s.uid !== uid || (s.mode & 0o077)))) throw Error('invalid lock parent')
  }
  const existing = lstatSync(path, { throwIfNoEntry: false })
  if (existing && (!existing.isDirectory() || existing.uid !== uid)) throw Error('invalid lock path')
  // Below the usual ephemeral range. A collision can only serialize unrelated
  // callers or time out. Never try another port for a busy lock.
  return 10000 + createHash('sha256').update(path).digest().readUInt32BE() % 22000
}

async function acquire(port) {
  const deadline = performance.now() + 600000
  for (let ms = 250; performance.now() < deadline; ms = Math.min(ms * 2, 4000)) {
    const server = createServer(socket => socket.destroy())
    try {
      server.listen({ host: '127.0.0.1', port, exclusive: true })
      await once(server, 'listening')
      return server
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error
      if (ms === 250) console.log('Waiting for verification lock')
      await delay(ms)
    }
  }
  throw Error('verification lock timeout')
}

async function run() {
  const lease = await acquire(portFor(process.env.PANDASTACK_VERIFY_LOCK))
  try {
    delete process.env.PANDASTACK_VERIFY_LOCK
    // Inherit the numeric descriptor, not the JS server. Bash and the capture
    // runner keep their own references even if this launcher is killed.
    const fd = lease._handle?.fd
    if (!Number.isInteger(fd) || fd < 3) throw Error('no lease descriptor')
    const script = fileURLToPath(new URL('./verify.sh', import.meta.url))
    const child = spawn('/bin/bash', [script, ...process.argv.slice(2)], {
      stdio: ['inherit', 'inherit', 'inherit', fd],
    })
    const [code] = await once(child, 'exit')
    return code ?? 1
  } finally {
    lease.close()
  }
}

try { process.exitCode = await run() }
catch {
  console.log('Cannot acquire verification lock\nVERIFY: FAIL')
  process.exitCode = 1
}
