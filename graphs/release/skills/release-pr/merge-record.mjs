// merge-record.mjs - the authoritative record of the merges PandaStack's code made: one JSON line per merge in
// <git-common-dir>/pandastack/policy-merges.jsonl. /release-pr's policy-merge (release-native.mjs) and the auto-merge
// verb (auto-merge.mjs) write it; scripts/review-burden.mjs counts it, never trailers. Only the run that claimed a
// merge's marker appends, once, after GitHub confirmed the merge. Honest limit: anyone who can write the git directory
// can append a forged line.
import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { safeGit } from '../../../hunt/skills/bughunt/git-env.mjs'

export const RECORD_FILE = 'policy-merges.jsonl'

// <git-common-dir>/pandastack for the repository at top, made 0700; null when git cannot say where it is.
export function pandastackDir(top) {
  const r = safeGit(top, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  if (!r.ok || !r.stdout.endsWith('\n') || r.stdout.length < 2) return null
  const dir = join(r.stdout.slice(0, -1), 'pandastack')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!lstatSync(dir).isDirectory()) return null
  chmodSync(dir, 0o700)
  return dir
}

// Appends line, as one JSON line, synced. The merge already happened, so a failure returns false, never throws.
export function appendRecord(top, line) {
  let fd
  try {
    const dir = pandastackDir(top)
    if (dir === null) return false
    fd = openSync(join(dir, RECORD_FILE), 'a', 0o600)
    writeSync(fd, `${JSON.stringify(line)}\n`)
    fsyncSync(fd)
    return true
  } catch { return false } finally {
    if (fd !== undefined) try { closeSync(fd) } catch { /* the line is written and synced */ }
  }
}
