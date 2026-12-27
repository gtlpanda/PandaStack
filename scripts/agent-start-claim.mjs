// The destination of `agent start --prepare`. It is taken only by creating it, and nothing here deletes a folder with
// its contents: no scan can prove that a folder is unused, so whatever is in the way is reported to a person.
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'

// Each call's nonce is in the names of its files, so removing one by name is the check that it is still this call's:
// a destination that was moved away and claimed again holds other names.
const markerName = nonce => '.pandastack-prepare-' + nonce + '.json'
const isMarker = name => /^\.pandastack-prepare-[0-9a-f-]{36}\.json$/.test(name)
const claimLimit = 4096

export class CloneClaimError extends Error {}

// Who claimed an existing destination, for the message only: nothing is decided from it. Anything that is not
// exactly what a claim holds counts as unreadable, so no foreign text reaches the terminal.
function describeClaim(destination) {
  try {
    const markers = readdirSync(destination).filter(isMarker)
    if (markers.length !== 1) throw Error()
    const file = join(destination, markers[0]), stat = lstatSync(file)
    if (!stat.isFile() || stat.size > claimLimit) throw Error()
    const { worker, pid, host, time } = JSON.parse(readFileSync(file, 'utf8'))
    const plain = value => typeof value === 'string' && /^[a-zA-Z0-9.:_-]{1,253}$/.test(value)
    if (![worker, host, time].every(plain) || !Number.isSafeInteger(pid) || pid < 1) throw Error()
    return 'claimed for worker ' + worker + ' by process ' + pid + ' on ' + host + ' at ' + time
  } catch { return 'it holds no readable claim' }
}

const taken = destination => new CloneClaimError('clone destination already exists: ' + destination + ' (' +
  describeClaim(destination) + '); make sure nothing uses it, then remove it')

export function checkCloneClaim({ destination }) {
  if (lstatSync(destination, { throwIfNoEntry: false })) throw taken(destination)
}

const sayLeft = destination =>
  console.error('left in place: ' + destination + '; make sure nothing uses it, then remove it')

// Frees the destination only when it holds nothing but this call's own two files; rmdir refuses anything later.
function release(destination, marker, logFile) {
  try {
    const names = readdirSync(destination)
    if (names.every(name => [marker, logFile].includes(join(destination, name)))) {
      rmSync(logFile, { force: true })
      unlinkSync(marker) // throws when the destination no longer holds this call's claim, even if it is empty
      return rmdirSync(destination)
    }
  } catch { /* It stays. */ }
  sayLeft(destination)
}

function writeClaim(destination, marker, worker) {
  const claim = { worker, pid: process.pid, host: hostname(), time: new Date().toISOString() }
  try { writeFileSync(marker, JSON.stringify(claim), { mode: 0o600, flag: 'wx' }) }
  catch (error) {
    // The folder was made a moment ago and nothing ran in it; rmdir still refuses if anything is there.
    try { rmSync(marker, { force: true }); rmdirSync(destination) } catch { sayLeft(destination) }
    throw error
  }
}

// Creates the destination, runs prepare({ logFile, nonce }) to fill it, and removes the claim when that succeeds.
export async function withCloneClaim(options, prepare) {
  const { destination, worker, signal } = options
  const checkSignal = () => { if (signal?.aborted) throw new CloneClaimError('worker prepare interrupted') }
  checkSignal()
  checkCloneClaim(options)
  try { mkdirSync(destination, { mode: 0o700 }) } // refuses anything already there, an empty folder too
  catch (error) { throw error.code === 'EEXIST' ? taken(destination) : error }
  const nonce = randomUUID()
  const marker = join(destination, markerName(nonce)), logFile = join(destination, '.pandastack-git-' + nonce + '.log')
  writeClaim(destination, marker, worker)
  try {
    await prepare({ logFile, nonce })
    checkSignal()
    rmSync(logFile, { force: true })
    unlinkSync(marker)
  } catch (error) {
    release(destination, marker, logFile)
    throw error
  }
}
