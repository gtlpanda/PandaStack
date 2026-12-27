import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, readdirSync,
  renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const marker = '.pandastack-prepare.json'
const markerLimit = 8192
const pid = value => Number.isInteger(value) && value > 0 && value <= 2147483647
const owner = stat => process.getuid === undefined || stat.uid === process.getuid()

export class CloneClaimError extends Error {}

function readClaim(directory) {
  let fd
  try {
    const dir = lstatSync(directory)
    if (!dir.isDirectory() || !owner(dir) || (dir.mode & 0o777) !== 0o700) return null
    fd = openSync(join(directory, marker), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile() || !owner(stat) || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 || stat.size > markerLimit) return null
    const buffer = Buffer.allocUnsafe(markerLimit + 1)
    let used = 0, count
    while (used < buffer.length && (count = readSync(fd, buffer, used, buffer.length - used, null))) used += count
    if (used > markerLimit || used !== stat.size) return null
    const data = JSON.parse(buffer.toString('utf8', 0, used))
    if (data.version !== 1 || typeof data.nonce !== 'string' || !/^[a-f0-9-]{36}$/.test(data.nonce) ||
        !pid(data.pid) || (data.childPid !== null && (!pid(data.childPid) || data.childPid === 1))) return null
    return { ...data, dev: dir.dev, ino: dir.ino }
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function live(id) {
  try { process.kill(id, 0); return true }
  catch (error) { return error.code !== 'ESRCH' }
}

function takeRecoveryLock(destination, nonce) {
  const lock = join(destination, '.pandastack-reclaim-' + nonce)
  const ownerName = 'owner-' + process.pid + '-' + randomUUID()
  const staged = mkdtempSync(join(destination, '.pandastack-recovery-owner-'))
  const blocked = () => new CloneClaimError('clone destination is already being recovered')
  try {
    writeFileSync(join(staged, ownerName), '', { mode: 0o600, flag: 'wx' })
    try {
      // Publish a nonempty directory atomically. An empty lock from a prior
      // interrupted removal can be replaced without exposing a new owner gap.
      renameSync(staged, lock)
    } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw blocked()
      const dir = lstatSync(lock)
      if (!dir.isDirectory() || !owner(dir) || (dir.mode & 0o777) !== 0o700) throw blocked()
      const names = readdirSync(lock)
      const match = names.length === 1 && /^owner-([1-9]\d*)-[a-f0-9-]{36}$/.exec(names[0])
      if (!match || !pid(Number(match[1])) || live(Number(match[1]))) throw blocked()
      const staleOwner = join(lock, names[0])
      const stat = lstatSync(staleOwner)
      if (!stat.isFile() || !owner(stat) || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 || stat.size !== 0) throw blocked()
      // Another retry cannot lose its marker: each marker name is unique,
      // and rename cannot overwrite a recovery directory with a live marker.
      unlinkSync(staleOwner)
      try { renameSync(staged, lock) }
      catch { throw blocked() }
    }
    return () => {
      unlinkSync(join(lock, ownerName))
      try { rmdirSync(lock) }
      catch (error) { if (!['ENOTEMPTY', 'ENOENT'].includes(error.code)) throw error }
    }
  } finally {
    rmSync(staged, { recursive: true, force: true })
  }
}

function sameClaim(a, b) {
  return a && b && a.nonce === b.nonce && a.dev === b.dev && a.ino === b.ino
}

function writeInitialClaim(destination, value) {
  const path = join(destination, marker)
  const directory = lstatSync(destination)
  let fd, file
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
    file = fstatSync(fd)
    writeFileSync(fd, JSON.stringify(value))
  } catch (error) {
    try {
      const current = lstatSync(destination)
      if (current.dev === directory.dev && current.ino === directory.ino) {
        if (file) {
          const partial = lstatSync(path)
          if (partial.dev === file.dev && partial.ino === file.ino) unlinkSync(path)
        }
        rmdirSync(destination)
      }
    } catch { /* Keep a changed or unverified destination intact. */ }
    throw error
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function staleClaim(claim, { destination, source, worker }) {
  return claim?.destination === destination && claim.source === source && claim.worker === worker &&
    !live(claim.pid) && (claim.childPid === null || !live(-claim.childPid))
}

export function checkCloneClaim(options) {
  try { lstatSync(options.destination) }
  catch (error) { if (error.code === 'ENOENT') return; throw error }
  if (!staleClaim(readClaim(options.destination), options)) throw new CloneClaimError('clone destination already exists')
}

function takeClaim(options) {
  const { destination, source, worker } = options
  let quarantine
  try {
    mkdirSync(destination, { mode: 0o700 })
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    const stale = readClaim(destination)
    if (!staleClaim(stale, options)) throw new CloneClaimError('clone destination already exists')

    // Competing retries of this same claim must not both move the directory.
    const releaseRecovery = takeRecoveryLock(destination, stale.nonce)
    let moved = false
    try {
      const current = readClaim(destination)
      if (!sameClaim(current, stale) || !staleClaim(current, options)) {
        throw new CloneClaimError('clone destination changed during recovery')
      }
      quarantine = mkdtempSync(join(dirname(destination), '.pandastack-recover-'))
      const retired = join(quarantine, 'claim')
      renameSync(destination, retired)
      moved = true
      if (!sameClaim(readClaim(retired), stale)) {
        throw new CloneClaimError('clone claim changed during recovery')
      }
      rmSync(retired, { recursive: true })
      mkdirSync(destination, { mode: 0o700 })
    } finally {
      if (!moved) releaseRecovery()
      if (quarantine) {
        // A changed or unreadable claim stays intact in quarantine.
        try { rmdirSync(quarantine) } catch (error) { if (error.code !== 'ENOTEMPTY') throw error }
      }
    }
  }

  const value = { version: 1, destination, source, worker, pid: process.pid, childPid: null, nonce: randomUUID() }
  writeInitialClaim(destination, value)
  const identity = readClaim(destination)
  if (identity?.nonce !== value.nonce) throw new CloneClaimError('could not verify worker checkout claim')
  return { value, identity }
}

export async function withCloneClaim(options, prepare) {
  const { destination, signal } = options
  const checkSignal = () => {
    if (signal?.aborted) throw new CloneClaimError('worker prepare interrupted')
  }
  checkSignal()
  const { value, identity } = takeClaim(options)
  const stage = join(destination, '.pandastack-checkout')
  const logFile = join(destination, '.pandastack-git.log')
  const markerPath = join(destination, marker)
  const onSpawn = child => {
    if (!pid(child.pid) || child.pid === 1) return
    const updated = { ...value, childPid: child.pid }
    const staged = markerPath + '.next'
    writeFileSync(staged, JSON.stringify(updated), { mode: 0o600, flag: 'wx' })
    renameSync(staged, markerPath)
  }
  let ready = false
  try {
    await prepare({ stage, logFile, onSpawn })
    checkSignal()
    for (const file of [logFile, logFile + '.stderr']) rmSync(file, { force: true })
    const names = readdirSync(stage)
    if (names.some(name => [marker, '.pandastack-checkout'].includes(name.toLowerCase()))) {
      throw new CloneClaimError('worker checkout contains a reserved prepare path')
    }
    if (!sameClaim(readClaim(destination), identity)) throw new CloneClaimError('worker checkout claim changed')
    for (const name of names) renameSync(join(stage, name), join(destination, name))
    rmdirSync(stage)
    unlinkSync(markerPath)
    ready = true
  } finally {
    if (!ready && sameClaim(readClaim(destination), identity)) rmSync(destination, { recursive: true })
  }
}
