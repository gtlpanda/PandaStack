// A wrapper run's Codex endpoint (G5.2b, D138, spec/contracts/g5-codex-endpoints.md "A run of several steps").
// A graph wrapper (/dev, /blueprint, /release-pr, the QA loop) runs the graph host several times per run, each a fresh
// invocation, so the checkpoint binding never sees one step switch the endpoint another chose. Instead the run's first
// step records its endpoint here, and every later step must name the same one: a dropped or changed name refuses before
// anything is created or sent, so it can never quietly run on the account's own provider. The record holds the
// binding's provider `codex@<name>:<digest>`, so a base URL edited between steps refuses too.
//
// The record is the file `codex-endpoint.json` in the wrapper's state directory, written only when the run names an
// endpoint. No record means none, which is also how every run started before G5.2b reads.
import { randomBytes } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { TextDecoder } from 'node:util'
import { ENDPOINT_NAME, cachedAgentConfig } from '../../../scripts/agent-config.mjs'
import { ENDPOINT_PROVIDER, codexEndpoint, codexEndpointForProvider } from './codex-endpoints.mjs'

export const ENDPOINT_RECORD = 'codex-endpoint.json'
const MAX_RECORD_BYTES = 4096

/** The exit each refusal of this module maps to in a wrapper: 2 for a refusal a person resolves, 3 for a file failure. */
export const RUN_ENDPOINT_EXITS = Object.freeze({
  ENDPOINT_MISMATCH: 2, ENDPOINT_UNKNOWN: 2, ENDPOINT_CHANGED: 2, ENDPOINT_RECORD_INVALID: 2, AGENT_CONFIG_INVALID: 2,
  IO_ERROR: 3,
})

const refusal = code => Object.assign(new Error(`Codex endpoint: ${code}.`), { code })

/** Whether `value` is a well-formed endpoint name (the args-file rule; whether the config defines it is checked later). */
export const isEndpointName = value => typeof value === 'string' && ENDPOINT_NAME.test(value)

// The code tree's config, or AGENT_CONFIG_INVALID: a missing, unreadable or invalid config never reads as "no endpoint".
function config(readConfig) {
  try { return readConfig() } catch { throw refusal('AGENT_CONFIG_INVALID') }
}

/**
 * A run's first step: the endpoint `name` names, `{name, baseUrl, provider}`, or null when `name` is undefined. Reads
 * only the config; throws ENDPOINT_UNKNOWN or AGENT_CONFIG_INVALID. Call it before the step creates anything.
 */
export function resolveRunEndpoint(name, readConfig = cachedAgentConfig) {
  if (name === undefined) return null
  return codexEndpoint(config(readConfig), name)
}

/**
 * A run's first step: makes `endpoint` (resolveRunEndpoint's result) the run's record in `dir`, which must exist. An
 * endpoint is written (0600, temporary file then rename); null removes any earlier run's record. Throws IO_ERROR.
 */
export function writeRunEndpoint(dir, endpoint) {
  const file = join(dir, ENDPOINT_RECORD)
  if (endpoint === null) {
    try { unlinkSync(file) } catch (error) { if (error?.code !== 'ENOENT') throw refusal('IO_ERROR') }
    return
  }
  const temp = `${file}.tmp-${randomBytes(8).toString('hex')}`
  try {
    writeFileSync(temp, JSON.stringify({ provider: endpoint.provider }) + '\n', { mode: 0o600, flag: 'wx' })
    renameSync(temp, file)
  } catch {
    try { unlinkSync(temp) } catch { /* it may never have been created */ }
    throw refusal('IO_ERROR')
  }
}

/**
 * A later step of a run: the endpoint its first step recorded in `dir` must be `name` (undefined when the run has
 * none). Returns `name`, the endpoint to pass the host. Throws, before anything is created:
 * - ENDPOINT_MISMATCH: one of the two names an endpoint and the other does not, or they differ;
 * - ENDPOINT_UNKNOWN or ENDPOINT_CHANGED: the config no longer defines the recorded endpoint, or its base URL moved;
 * - ENDPOINT_RECORD_INVALID: the record does not parse to exactly the object writeRunEndpoint writes (it never
 *   reads as none);
 * - AGENT_CONFIG_INVALID, IO_ERROR.
 */
export function checkRunEndpoint(dir, name, readConfig = cachedAgentConfig) {
  const recorded = readRunEndpoint(dir)
  if (recorded === null) {
    if (name !== undefined) throw refusal('ENDPOINT_MISMATCH')
    return undefined
  }
  if (name === undefined || ENDPOINT_PROVIDER.exec(recorded)[1] !== name) throw refusal('ENDPOINT_MISMATCH')
  codexEndpointForProvider(config(readConfig), recorded)
  return name
}

/**
 * Whether `dir` holds a run record, for a wrapper that tells its first step by the files it finds. Anything at the
 * record's path counts, a symbolic link or a directory included, so a damaged record is checked (and refused as
 * ENDPOINT_RECORD_INVALID) rather than read as none. A missing `dir` holds none. Throws IO_ERROR.
 */
export function hasRunEndpoint(dir) {
  try {
    lstatSync(join(dir, ENDPOINT_RECORD))
    return true
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false
    throw refusal('IO_ERROR')
  }
}

/**
 * One step of a run, before the step creates anything. Returns `{name, chosen}`: `name` is the endpoint to pass the
 * host (undefined for none).
 * - The first step (`first` true) resolves `name`. `chosen` is the endpoint, or null for none, which the step records
 *   with writeRunEndpoint once its own refusals are past.
 * - A later step checks `name` against the record. `chosen` is undefined: there is nothing to record.
 * Throws as resolveRunEndpoint and checkRunEndpoint do.
 */
export function runEndpointStep(dir, name, first, readConfig = cachedAgentConfig) {
  if (first) return { name, chosen: resolveRunEndpoint(name, readConfig) }
  return { name: checkRunEndpoint(dir, name, readConfig), chosen: undefined }
}

/**
 * Runs `fn`, a call into this module, for a wrapper. A throw becomes `refuse(code, exit)`, the wrapper's own refusal,
 * with the exit RUN_ENDPOINT_EXITS gives the code. Any other throw is `refuse('IO_ERROR', 3)`.
 */
export function runEndpointCall(fn, refuse) {
  try {
    return fn()
  } catch (error) {
    // Own keys only: an inherited name such as `toString` is not one of this module's codes.
    const code = error?.code
    throw typeof code === 'string' && Object.hasOwn(RUN_ENDPOINT_EXITS, code) ? refuse(code, RUN_ENDPOINT_EXITS[code]) : refuse('IO_ERROR', 3)
  }
}

// The recorded provider, or null when there is no record. A symbolic link, a directory, an oversized file, or
// content that does not parse to exactly {"provider": "<codex@name:digest>"} is ENDPOINT_RECORD_INVALID. (JSON
// parsing still allows whitespace, a byte-order mark, and a repeated key whose last value wins.)
function readRunEndpoint(dir) {
  let fd
  try {
    fd = openSync(join(dir, ENDPOINT_RECORD), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null
    if (error?.code === 'ELOOP') throw refusal('ENDPOINT_RECORD_INVALID')
    throw refusal('IO_ERROR')
  }
  let bytes
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > MAX_RECORD_BYTES) throw refusal('ENDPOINT_RECORD_INVALID')
    const buffer = Buffer.alloc(MAX_RECORD_BYTES + 1)
    let length = 0
    for (let n; length < buffer.length && (n = readSync(fd, buffer, length, buffer.length - length, null)) > 0;) length += n
    if (length > MAX_RECORD_BYTES) throw refusal('ENDPOINT_RECORD_INVALID')
    bytes = buffer.subarray(0, length)
  } catch (error) {
    throw error?.code === 'ENDPOINT_RECORD_INVALID' ? error : refusal('IO_ERROR')
  } finally {
    closeSync(fd)
  }
  return parseRecord(bytes)
}

function parseRecord(bytes) {
  let value
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) } catch { throw refusal('ENDPOINT_RECORD_INVALID') }
  const plain = value !== null && typeof value === 'object' && !Array.isArray(value)
  if (!plain || Object.keys(value).length !== 1 || !Object.hasOwn(value, 'provider') || typeof value.provider !== 'string' ||
    !ENDPOINT_PROVIDER.test(value.provider)) {
    throw refusal('ENDPOINT_RECORD_INVALID')
  }
  return value.provider
}
