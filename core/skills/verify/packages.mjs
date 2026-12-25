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
import { readdirSync, lstatSync, readFileSync, existsSync, realpathSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, resolve, join, basename } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

export function portFor(path) {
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
  const physical = existing ? realpathSync.native(path) : join(realpathSync.native(dirname(path)), basename(path))
  // The reserved leaf need not exist. Fold case conservatively,
  // including on case-sensitive volumes where this only adds contention.
  // Expand multi-character folds and unify final forms (ß/ss, ς/σ).
  // Drop default ignorables as on Linux casefolded directories.
  const key = physical.normalize('NFD').replace(/\p{Default_Ignorable_Code_Point}/gu, '')
    .toLowerCase().toUpperCase().toLowerCase().normalize('NFD')
  return 10000 + createHash('sha256').update(key).digest().readUInt32BE() % 22000
}

async function acquireVerificationLease(path, signal, onWait) {
  const port = portFor(path)
  const deadline = performance.now() + 600000
  for (let ms = 250; performance.now() < deadline; ms = Math.min(ms * 2, 4000)) {
    signal?.throwIfAborted()
    const server = createServer(socket => socket.destroy())
    try {
      server.listen({ host: '127.0.0.1', port, exclusive: true })
      await once(server, 'listening')
      return server
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error
      if (ms === 250) onWait?.()
      await delay(ms, undefined, { signal })
    }
  }
  throw Error('verification lock timeout')
}

export async function withVerificationLease(path, signal, action, onWait) {
  const lease = await acquireVerificationLease(path, signal, onWait)
  let child, closed, stopping = false, killed = false
  function start(command, args, options) {
    signal?.throwIfAborted()
    const fd = lease._handle?.fd
    if (child || !Number.isInteger(fd) || fd < 3) throw Error('invalid lease descriptor')
    child = spawn(command, args, { ...options, detached: true,
      env: { ...options.env, PANDASTACK_VERIFY_LEASE: '3' },
      stdio: [...options.stdio, fd] })
    closed = new Promise(resolve => child.once('close', resolve))
    return child
  }
  // Both callers own the scheduler group. Notify capture first, prevent
  // another check from being scheduled, and reap before closing the lease.
  function stop() {
    if (stopping) return killed
    stopping = true
    if (child?.pid > 1 && child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, 'SIGTERM') } catch { /* group already gone */ }
      killed = child.kill('SIGKILL') === true
    }
    return killed
  }
  try {
    signal?.throwIfAborted()
    signal?.addEventListener('abort', stop, { once: true })
    return await action({ start, stop })
  } finally {
    signal?.removeEventListener('abort', stop)
    if (child) {
      stop()
      await closed
    }
    lease.close()
  }
}

async function runLocked({ start }) {
  delete process.env.PANDASTACK_VERIFY_LOCK
  const script = realpathSync(fileURLToPath(new URL('./verify.sh', import.meta.url)))
  const child = start('/bin/bash', [script, ...process.argv.slice(3)], {
    env: process.env, stdio: ['inherit', 'pipe', 'inherit'],
  })
  let tail = '', evidence = false
  child.stdout.on('data', data => {
    const output = tail + data
    evidence ||= /^VERIFY_EVIDENCE: .+\/manifest\.json$/m.test(output)
    tail = output.slice(-8192)
  })
  child.stdout.pipe(process.stdout, { end: false })
  const [code] = await once(child, 'close')
  if (code === 0 && evidence && /(?:^|\n)VERIFY: PASS\n$/.test(tail)) return 0
  if (!/(?:^|\n)VERIFY: FAIL\n$/.test(tail)) console.log('VERIFY: FAIL')
  return 1
}

// Keep both entry points in the installed verifier file set (P2-09).
// Immediate Node subprojects only; never traverse dependencies or directory symlinks.
export function packageDirs(root, { runnableOnly = false } = {}) {
  const dirs = []
  for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
    const dir = join(root, entry.name)
    const manifest = join(dir, 'package.json')
    if (!existsSync(manifest)) continue
    if (!entry.isDirectory() || !lstatSync(manifest).isFile()) throw new Error(`unsafe package path: ${entry.name}`)
    const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
    if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) throw new Error(`invalid package manifest: ${entry.name}`)
    if (!runnableOnly || ['lint', 'typecheck', 'test'].some(s => typeof pkg.scripts?.[s] === 'string' && pkg.scripts[s].trim())) dirs.push(entry.name)
  }
  return dirs
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  if (process.argv[2] === '--verify-locked') {
    const controller = new AbortController()
    const abort = () => controller.abort()
    for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(name, abort)
    try {
      process.exitCode = await withVerificationLease(process.env.PANDASTACK_VERIFY_LOCK, controller.signal,
        runLocked, () => console.log('Waiting for verification lock'))
    } catch {
      console.log('Cannot acquire verification lock\nVERIFY: FAIL')
      process.exitCode = 1
    } finally {
      for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.off(name, abort)
    }
  } else {
    try { for (const dir of packageDirs(process.argv[2], { runnableOnly: true })) process.stdout.write(`${dir}\0`) }
    catch (e) { console.error(e.message); process.exitCode = 1 }
  }
}
