// The destination of `agent start --prepare`. It is taken only by creating it, and nothing here deletes a folder with
// its contents: no scan can prove that a folder is unused, so whatever is in the way is reported to a person.
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'

const marker = '.pandastack-prepare.json'
const log = '.pandastack-git.log'
const claimLimit = 4096

export class CloneClaimError extends Error {}

// Who claimed an existing destination, for the message only: nothing is decided from it. Anything that is not
// exactly what a claim holds counts as unreadable, so no foreign text reaches the terminal.
function describeClaim(destination) {
  try {
    const file = join(destination, marker), stat = lstatSync(file)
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

// Frees the destination only when it holds nothing but this call's own two files; rmdir refuses anything later.
function release(destination) {
  try {
    const names = readdirSync(destination)
    if (names.every(name => name === marker || name === log)) {
      for (const name of names) unlinkSync(join(destination, name))
      return rmdirSync(destination)
    }
  } catch { /* It stays. */ }
  console.error('left in place: ' + destination + '; make sure nothing uses it, then remove it')
}

// Creates the destination, runs prepare({ logFile }) to fill it, and removes the claim when that succeeds.
export async function withCloneClaim(options, prepare) {
  const { destination, worker, signal } = options
  const checkSignal = () => { if (signal?.aborted) throw new CloneClaimError('worker prepare interrupted') }
  checkSignal()
  checkCloneClaim(options)
  try { mkdirSync(destination, { mode: 0o700 }) } // refuses anything already there, an empty folder too
  catch (error) { throw error.code === 'EEXIST' ? taken(destination) : error }
  const logFile = join(destination, log)
  try {
    const claim = { worker, pid: process.pid, host: hostname(), time: new Date().toISOString() }
    writeFileSync(join(destination, marker), JSON.stringify(claim), { mode: 0o600, flag: 'wx' })
    await prepare({ logFile })
    checkSignal()
    if (lstatSync(logFile, { throwIfNoEntry: false })) unlinkSync(logFile)
    unlinkSync(join(destination, marker))
  } catch (error) {
    release(destination)
    throw error
  }
}
