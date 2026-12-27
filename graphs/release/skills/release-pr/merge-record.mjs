// merge-record.mjs - the authoritative record of the merges PandaStack's code made: one JSON line per merge in
// <git-common-dir>/pandastack/policy-merges.jsonl. /release-pr's policy-merge (release-native.mjs) and the auto-merge
// verb (auto-merge.mjs) write it; scripts/review-burden.mjs counts it, never trailers. Only the run that claimed a
// merge's marker appends, once, after GitHub confirmed the merge. Honest limit: anyone who can write the git directory
// can append a forged line.
import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { safeGit } from '../../../hunt/skills/bughunt/git-env.mjs'

export const RECORD_FILE = 'policy-merges.jsonl'
// Who merged: /release-pr's policy-merge, or the auto-merge verb.
export const MERGED_BY = Object.freeze({ policy: 'policy/v1', automerge: 'automerge/v1' })

// The merge message body. Its trailers are a label for people and git log, never an authority: the record is.
export function mergeBody(head, by) {
  if (!Object.values(MERGED_BY).includes(by)) throw new Error(`unknown merger ${String(by)}`)
  return `Merged by the PandaStack merge policy at ${head}.\n\nPandaStack-Merged-By: ${by}\nPandaStack-Policy-Head: ${head}\n`
}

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

// The first /release-pr merge attempt of PR pr left in any worktree of this clone (release-native.mjs writes
// <git-dir>/harness-release/<pr>/merge-attempt.json, per worktree), in words, or null when there is none.
export function releaseAttempt(repo, pr) {
  const r = safeGit(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  if (!r.ok || !r.stdout.endsWith('\n')) return 'cannot find the git directory to look for /release-pr merge attempts'
  const common = r.stdout.slice(0, -1)
  let worktrees = []
  try { worktrees = readdirSync(join(common, 'worktrees')).map(w => join(common, 'worktrees', w)) } catch (e) { if (e?.code !== 'ENOENT') return `cannot list ${join(common, 'worktrees')}: ${e.message}` }
  for (const gitDir of [common, ...worktrees]) {
    const file = join(gitDir, 'harness-release', String(pr), 'merge-attempt.json')
    try { lstatSync(file) } catch (e) { if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') continue; return `${file} cannot be read: ${e.message}` }
    return `${file}: a /release-pr merge of PR ${pr} is unresolved. Check the PR; a person deletes that file to let it merge here`
  }
  return null
}
