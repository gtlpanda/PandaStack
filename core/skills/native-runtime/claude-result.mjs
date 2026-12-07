// Reading a Claude session's stream-json log (G4): its final result line and the tail of a file, plus how a
// session ended, judged from its error channels. One copy, shared by autobuild's loop and /build-app's driver.
// The Codex reader is codex-result.mjs; its result has the same subtype/is_error shape, so autobuild's loop
// judges both backends with errorChannelVerdict. The classifier underneath is limits.mjs's classifyOutcome.
import { existsSync, readFileSync } from 'node:fs'
import { classifyOutcome, errorResult } from './limits.mjs'

const TAIL_CHARS = 20000

/** The session's last parsable `"type":"result"` line, or null (no file, no result line). */
export function readClaudeResult(file) {
  if (!existsSync(file)) return null
  const lines = readFileSync(file, 'utf8').trim().split('\n').reverse()
  for (const line of lines) {
    if (!line.includes('"type":"result"')) continue
    try { return JSON.parse(line) } catch { /* a truncated line: keep looking */ }
  }
  return null
}

/** The last 20000 characters of a file, or '' when it does not exist. */
export function readTail(file) {
  return existsSync(file) ? readFileSync(file, 'utf8').slice(-TAIL_CHARS) : ''
}

/**
 * How the session ended, from the API's point of view: `classifyOutcome` over the stop-failure record, the
 * result only when it is an error, and the stderr tail. Only error channels are read, since a successful
 * transcript may well discuss logins or limits in product code.
 */
export function errorChannelVerdict({ result = null, stopFailure = null, stderrFile }) {
  return classifyOutcome({ stopFailure, result: errorResult(result), text: readTail(stderrFile) })
}
