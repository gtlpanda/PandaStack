// The one reader of the machine setting for Codex's sandbox: ~/.config/pandastack/codex.json,
// {"builderSandbox": "on" | "off"}. "off" is for builder sessions only; review, hunt, audit and release steps stay
// sandboxed whatever it says. It is a machine file because a pull request can edit any repository file: a repository
// may only force the sandbox on. Anything unclear means on, with the reason. Hosts call this, show the reason and pass the answer
// down; the argument builder never reads it.
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { record } from './boundary.mjs'

export const MODE_FILE = '.config/pandastack/codex.json'
const MAX_BYTES = 4096
// The whole file, matched as text: JSON.parse would keep the last of two repeated keys and hide the conflict.
const EXACT = /^[ \t\r\n]*\{[ \t\r\n]*"builderSandbox"[ \t\r\n]*:[ \t\r\n]*"(on|off)"[ \t\r\n]*\}[ \t\r\n]*$/

// {value} (null when there is no file) or {reason} when the file does not clearly say on or off.
function machineSetting(home) {
  if (typeof home !== 'string' || !isAbsolute(home)) return { value: null }
  const file = join(home, MODE_FILE)
  let fd
  try {
    // Non-blocking, so opening a named pipe returns at once instead of waiting for a writer.
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK)
    if (!fstatSync(fd).isFile()) return { reason: `${file} is not a regular file.` }
    const buffer = Buffer.alloc(MAX_BYTES + 1)
    let size = 0, got
    while (size < buffer.length && (got = readSync(fd, buffer, size, buffer.length - size, null)) > 0) size += got
    if (size > MAX_BYTES) return { reason: `${file} is larger than ${MAX_BYTES} bytes.` }
    const setting = EXACT.exec(buffer.toString('utf8', 0, size))
    return setting ? { value: setting[1] } : { reason: `${file} must be exactly {"builderSandbox": "on"} or {"builderSandbox": "off"}.` }
  } catch (error) {
    return error.code === 'ENOENT' ? { value: null } : { reason: `Cannot read ${file} (${error.code}).` }
  } finally { if (fd !== undefined) closeSync(fd) }
}

/** Whether Codex builder sessions run sandboxed: `{builderSandbox: 'on' | 'off', source}`, plus `reason` when a setting was unclear and the sandbox stays on because of it. */
export function readBuilderSandbox({ env, repoValue } = {}) {
  if (!record(env)) throw Object.assign(new Error('readBuilderSandbox needs the environment.'), { code: 'INVALID_CODEX_MODE' })
  const { value, reason } = machineSetting(env.HOME)
  const on = (source, why) => ({ builderSandbox: 'on', source, ...(why ? { reason: `${why} The Codex builder sandbox stays on.` } : {}) })
  if (repoValue !== undefined) return on('repository', repoValue === 'on' ? reason : 'A repository can only set the Codex builder sandbox to "on".')
  if (reason) return on('machine', reason)
  return value === null ? on('default') : { builderSandbox: value, source: 'machine' }
}
