import { randomUUID } from 'node:crypto'
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readSync, readdirSync,
  renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const marker = '.pandastack-prepare.json'
const checkoutName = '.pandastack-checkout'
const logName = '.pandastack-git.log'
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

// The names a preparation makes in its folder. Anything else there belongs to someone else.
const ownNames = new Set([marker, marker + '.next', checkoutName, logName, logName + '.stderr'])
const ownName = name => ownNames.has(name) ||
  /^\.pandastack-(?:reclaim-[a-f0-9-]{36}|recovery-owner-[a-zA-Z0-9]{6})$/.test(name)
const strangers = directory => readdirSync(directory).filter(name => !ownName(name))
const list = names => names.slice(0, 5).join(', ') + (names.length > 5 ? ', ...' : '')

// Removes only the names a preparation makes. Never deletes the folder with its contents: rmdir refuses if anything
// is left. Returns the names it left.
function removeOwn(directory) {
  for (const name of readdirSync(directory)) {
    if (ownName(name) && name !== marker) rmSync(join(directory, name), { recursive: true, force: true })
  }
  const left = strangers(directory)
  unlinkSync(join(directory, marker))
  if (!left.length) rmdirSync(directory)
  return left
}

// A folder being prepared may be removed or replaced at any time, so nothing else may be prepared inside it.
function checkAncestors(destination) {
  for (let dir = dirname(destination); ; dir = dirname(dir)) {
    if (lstatSync(join(dir, marker), { throwIfNoEntry: false })) {
      throw new CloneClaimError('clone destination is inside another worker checkout being prepared: ' + dir)
    }
    if (dir === dirname(dir)) return
  }
}

// Gives a finished folder its final name. A folder that holds anything is never replaced, whoever made it.
function renameToFree(from, destination) {
  const taken = () => new CloneClaimError('clone destination already exists')
  if (lstatSync(destination, { throwIfNoEntry: false })) throw taken()
  try { renameSync(from, destination) }
  catch (error) { throw ['EEXIST', 'ENOTEMPTY', 'ENOTDIR'].includes(error.code) ? taken() : error }
}

// Writes the marker in a folder of its own, then renames that to the destination: the destination never exists
// without its marker, and rename cannot replace a folder that holds anything.
function publishClaim(destination, value) {
  const staged = mkdtempSync(join(dirname(destination), '.pandastack-claim-'))
  const file = join(staged, marker)
  try {
    const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
    try { writeFileSync(fd, JSON.stringify(value)) } finally { closeSync(fd) }
    const identity = readClaim(staged)
    if (identity?.nonce !== value.nonce) throw new CloneClaimError('could not verify worker checkout claim')
    renameToFree(staged, destination)
    return identity
  } catch (error) {
    try { rmSync(file, { force: true }); rmdirSync(staged) } catch { /* It holds no checkout and blocks no retry. */ }
    throw error
  }
}

function staleClaim(claim, { destination, source, worker }) {
  return claim?.destination === destination && claim.source === source && claim.worker === worker &&
    !live(claim.pid) && (claim.childPid === null || !live(-claim.childPid))
}

function checkNoStrangers(directory) {
  const names = strangers(directory)
  if (names.length) {
    throw new CloneClaimError('the interrupted checkout ' + directory + ' holds files a preparation did not make (' +
      list(names) + '); it was left in place, move it away to retry')
  }
}

export function checkCloneClaim(options) {
  checkAncestors(options.destination)
  try { lstatSync(options.destination) }
  catch (error) { if (error.code === 'ENOENT') return; throw error }
  if (!staleClaim(readClaim(options.destination), options)) throw new CloneClaimError('clone destination already exists')
}

// Removes the stale claim at the destination, if there is one, so that a new claim can take its place.
function retireStaleClaim(options) {
  const { destination } = options
  if (!lstatSync(destination, { throwIfNoEntry: false })) return
  const stale = readClaim(destination)
  if (!staleClaim(stale, options)) throw new CloneClaimError('clone destination already exists')
  checkNoStrangers(destination)

  // Competing retries of this same claim must not both move the directory.
  const releaseRecovery = takeRecoveryLock(destination, stale.nonce)
  let moved = false, quarantine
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
      throw new CloneClaimError('clone claim changed during recovery; it was kept in ' + retired)
    }
    checkNoStrangers(retired)
    removeOwn(retired)
  } finally {
    if (!moved) releaseRecovery()
    if (quarantine) {
      // A changed or unreadable claim stays intact in quarantine.
      try { rmdirSync(quarantine) } catch (error) { if (error.code !== 'ENOTEMPTY') throw error }
    }
  }
}

function takeClaim(options) {
  const { destination, source, worker } = options
  const value = { version: 1, destination, source, worker, pid: process.pid, childPid: null, nonce: randomUUID() }
  // Measured with the longest process number, which is added later.
  if (Buffer.byteLength(JSON.stringify({ ...value, childPid: 2147483647 })) > markerLimit) {
    throw new CloneClaimError('the source and clone paths are too long to record')
  }
  checkAncestors(destination)
  retireStaleClaim(options)
  return { value, identity: publishClaim(destination, value) }
}

// After a failed preparation. Whatever cannot be shown to be this claim's own stays, and is named.
function cleanUp(directory, identity) {
  let reason
  try {
    if (!sameClaim(readClaim(directory), identity)) reason = 'its claim changed'
    else {
      const left = removeOwn(directory)
      if (left.length) reason = 'this preparation did not make ' + list(left)
    }
  } catch (error) { reason = 'cleanup failed: ' + (error.code ?? error.message) }
  if (reason) console.error('left in place: ' + directory + ' (' + reason + ')')
}

export async function withCloneClaim(options, prepare) {
  const { destination, signal } = options
  const checkSignal = () => {
    if (signal?.aborted) throw new CloneClaimError('worker prepare interrupted')
  }
  checkSignal()
  const { value, identity } = takeClaim(options)
  const stage = join(destination, checkoutName)
  const logFile = join(destination, logName)
  const markerPath = join(destination, marker)
  const onSpawn = child => {
    if (!pid(child.pid) || child.pid === 1) return
    const updated = { ...value, childPid: child.pid }
    const staged = markerPath + '.next'
    writeFileSync(staged, JSON.stringify(updated), { mode: 0o600, flag: 'wx' })
    renameSync(staged, markerPath)
  }
  let claimDir = destination // where the claim is: beside the destination from the moment the checkout takes its place
  try {
    await prepare({ stage, logFile, onSpawn })
    checkSignal()
    for (const file of [logFile, logFile + '.stderr']) rmSync(file, { force: true })
    const names = readdirSync(stage)
    if (names.some(name => [marker, checkoutName].includes(name.toLowerCase()))) {
      throw new CloneClaimError('worker checkout contains a reserved prepare path')
    }
    if (!sameClaim(readClaim(destination), identity)) throw new CloneClaimError('worker checkout claim changed')
    const others = strangers(destination)
    if (others.length) throw new CloneClaimError('the clone destination holds files this preparation did not make: ' + list(others))
    chmodSync(stage, 0o700)
    // The checkout appears under its final name whole, or not at all: there is no half-published state to undo.
    const aside = mkdtempSync(join(dirname(destination), '.pandastack-publish-'))
    try { renameSync(destination, aside) } catch (error) { rmdirSync(aside); throw error }
    claimDir = aside
    renameToFree(join(aside, checkoutName), destination)
  } finally {
    cleanUp(claimDir, identity)
  }
}
