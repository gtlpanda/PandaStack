// Decisions preserve the incident. Applying them to admission is a separate step.
import { mkdirSync, readdirSync, realpathSync, rmdirSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { safeGit } from './git-env.mjs'
import { nativeArtifactHash, nativeArtifactPath, publishExclusiveArtifact, readNativeArtifact,
  readRefusalInventoryAtCommon, retainedReceiptBytes } from './native-status.mjs'

const store = 'native-resolutions'
const validText = s => typeof s === 'string' && s.trim() && Buffer.byteLength(s) <= 4096 && !/[\x00-\x1f\x7f\u0085\u2028\u2029]/.test(s)
const invalid = () => Object.assign(new Error('Invalid refusal resolution state. Preserve evidence for inspection.'), { code: 'REFUSAL_STATE_INVALID' })

export function refusalCommon(repo) {
  const result = safeGit(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  if (!result.ok || !result.stdout.endsWith('\n')) throw new Error('Cannot identify repository')
  return realpathSync(result.stdout.slice(0, -1))
}

// The checksum detects corruption, not forgery by someone who controls the store.
function encode({ digest, actor, at, reason }) {
  const body = { version: 1, digest, actor, at, reason }
  return Buffer.from(JSON.stringify({ ...body, checksum: nativeArtifactHash(JSON.stringify(body)) }) + '\n')
}

function readDecision(common, digest, names) {
  const archived = names.has(digest + '.receipt')
  if (archived) {
    const copy = readNativeArtifact(common, store + '/' + digest + '.receipt', 65536)
    if (nativeArtifactHash(copy) !== digest) throw invalid()
  }
  if (!names.has(digest + '.json')) return null
  if (!archived) throw invalid()
  const bytes = readNativeArtifact(common, store + '/' + digest + '.json', 32768)
  const record = JSON.parse(bytes.toString('utf8'))
  if (record.digest !== digest || !validText(record.reason) || !validText(record.actor) ||
      new Date(record.at).toISOString() !== record.at || !encode(record).equals(bytes)) throw invalid()
  return record
}

export function refusalInventory(common) {
  try {
    const entries = readRefusalInventoryAtCommon(common)
    const ids = new Set(entries.map(e => e.digest))
    if (ids.size !== entries.length) throw invalid()
    let names
    try { names = new Set(readdirSync(nativeArtifactPath(common, store))) }
    catch (e) { if (e.code !== 'ENOENT') throw e; names = new Set() }
    for (const name of names) {
      // Never inspect or unlink a staging name. Only the final hard link commits a record.
      if (/^\.native-status-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.tmp$/.test(name)) continue
      const match = /^([0-9a-f]{64})\.(?:json|receipt)$/.exec(name)
      if (!match || !ids.has(match[1])) throw invalid()
    }
    return entries.map((entry, index) => ({ ...entry, index, decision: readDecision(common, entry.digest, names) }))
  } catch { throw invalid() }
}

export function selectIncident(entries, id) {
  if (typeof id !== 'string' || !/^[a-f0-9]{6,64}$/i.test(id)) throw new Error('Expected a 6–64 character hex receipt ID')
  const matches = entries.filter(row => row.digest.startsWith(id.toLowerCase()))
  if (!matches.length) throw new Error('Unknown receipt ID')
  if (matches.length !== 1) throw new Error('Receipt ID is ambiguous. Use a longer prefix.')
  return matches[0]
}

export function resolveIncident(repo, id, reason) {
  return resolveEntry(repo, id, reason).decision
}

export function resolveEntry(repo, id, reason) {
  if (!validText(reason)) throw new Error('A nonempty single-line reason is required')
  const common = refusalCommon(repo)
  const lock = join(common, 'native-hunt.lock')
  try { mkdirSync(lock, { mode: 0o700 }) }
  catch { throw new Error('Cannot acquire native-hunt.lock. Inspect retained work.') }
  let committed
  try {
    const entry = selectIncident(refusalInventory(common), id)
    const { digest, index, decision } = entry
    if (decision) throw new Error('Receipt already resolved')
    const bytes = retainedReceiptBytes(common, digest, index === 0)
    const actor = userInfo().username
    if (!validText(actor)) throw new Error('Cannot identify local user')
    mkdirSync(nativeArtifactPath(common, store), { recursive: true, mode: 0o700 })
    const path = store + '/' + digest
    try { publishExclusiveArtifact(common, path + '.receipt', bytes) }
    catch (e) { if (e.code !== 'EEXIST') throw e }
    if (!readNativeArtifact(common, path + '.receipt', 65536).equals(bytes)) throw invalid()
    retainedReceiptBytes(common, digest, index === 0)
    const record = encode({ digest, actor, reason: reason.trim(), at: new Date().toISOString() })
    publishExclusiveArtifact(common, path + '.json', record)
    committed = digest
    return { ...entry, decision: JSON.parse(record) }
  } finally {
    try { rmdirSync(lock) }
    catch (error) {
      if (committed) throw new Error('Resolution committed for ' + committed + '. Inspect native-hunt.lock before continuing.')
      throw error
    }
  }
}
