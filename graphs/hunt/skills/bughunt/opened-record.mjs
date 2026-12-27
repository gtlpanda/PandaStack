// opened-record.mjs - the record that an agent opened a pull request (S2a hunt r2 F3). The review gate (gate.mjs)
// writes it when it allows an agent's `gh pr create`; the auto-merge verb reads it, and under autoMerge "all" merges
// only a PR that has one. A PR a person opened in their own terminal passes no hook, so it has none and waits for a
// person. Nothing else writes it: not the merge verb, not the sweep.
//
// This machine and this clone only. It lives in the clone's git directory, and anything that can write there, an
// agent included, can write one: it keeps a person's PR from merging by mistake, not an agent set on forging it.
//
//   <git-common-dir>/pandastack/opened/<authority>/<owner>/<name>/<encoded branch>.json
//   { v: 1, branch, heads: [40-hex, ...], at, clone: <real git-common-dir>, runtime: 'claude' | 'unknown' }
//
// runtime is 'claude' only when the hook input names a transcript in Claude Code's own projects directory. Codex runs
// the same gate with its own input, which reads as 'unknown': a Codex PR waits for a person until a test drives the
// gate's hook entry the way Codex does.
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'
import { safeGit } from './git-env.mjs'

const OID = /^[0-9a-f]{40}$/

// The clone's real git-common-dir, or null.
function commonDir(dir) {
  const r = safeGit(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  if (!r.ok || !r.stdout.endsWith('\n') || r.stdout.length < 2) return null
  try { return realpathSync(r.stdout.slice(0, -1)) } catch { return null }
}

// repoId: 'authority/owner/name' of the PR's repository, lower case (the gate's origin identity).
function recordPath(common, repoId, branch) {
  return join(common, 'pandastack', 'opened', ...repoId.toLowerCase().split('/'), `${encodeURIComponent(branch)}.json`)
}

// 'claude' when the hook input's transcript_path is a .jsonl file inside <CLAUDE_CONFIG_DIR or ~/.claude>/projects/,
// else 'unknown'.
export function runtimeOf(input, env = process.env) {
  try {
    const projects = realpathSync(join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects')) + sep
    const transcript = realpathSync(String(input?.transcript_path))
    return transcript.startsWith(projects) && transcript.endsWith('.jsonl') ? 'claude' : 'unknown'
  } catch { return 'unknown' }
}

// Writes (or replaces) the record for one allowed `gh pr create`. Throws when it cannot: the gate never denies for it,
// and a PR without a record only waits for a person.
export function writeOpened(dir, { repoId, branch, heads, runtime, at = new Date().toISOString() }) {
  const common = commonDir(dir)
  if (common === null) throw new Error('no git directory')
  const file = recordPath(common, repoId, branch)
  mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify({ v: 1, branch, heads, at, clone: common, runtime })}\n`, { mode: 0o600 })
  renameSync(tmp, file)
}

// null when an agent opened this PR from this clone: a record for the branch, written here by Claude's gate, with a
// head that is the PR head or one of its ancestors (the agent pushed more after opening it) and is not in the base
// (baseOid, the base's tip). A head the base holds is from an earlier PR on this branch name, already merged: it says
// nothing of this one. Else why not, in words.
export function notOpenedByAgent(dir, { authority, owner, name, branch, head, baseOid }) {
  if (typeof baseOid !== 'string' || !OID.test(baseOid)) return 'the base commit is not known, so no record can be checked against it'
  const common = commonDir(dir)
  if (common === null) return 'this clone has no git directory to read an opened-PR record from'
  const file = recordPath(common, `${authority}/${owner}/${name}`, branch)
  let record
  try { record = JSON.parse(readFileSync(file, 'utf8')) } catch (e) {
    return e?.code === 'ENOENT' ? `no record that an agent opened it from this clone (${file}): a PR a person opened waits for a person` : `${file} cannot be read`
  }
  if (record?.v !== 1 || record.branch !== branch || !Array.isArray(record.heads) || !record.heads.every(h => typeof h === 'string' && OID.test(h))) return `${file} is not an opened-PR record`
  if (record.clone !== common) return `${file} was written by another clone (${record.clone})`
  if (record.runtime !== 'claude') return `${file} was written by a runtime the gate cannot name (${record.runtime}): a person merges it`
  // git merge-base --is-ancestor: exit 0 yes, 1 no, anything else unknown (a commit not here), which never counts.
  const under = (a, b) => safeGit(dir, ['merge-base', '--is-ancestor', a, b]).status
  const mine = record.heads.filter(h => h === head || under(h, head) === 0)
  if (mine.some(h => under(h, baseOid) === 1)) return null
  return mine.length ? `every head an agent opened ${branch} at is already in the base: that was an earlier PR` : `no head an agent opened ${branch} at is the PR head ${head.slice(0, 12)} or under it`
}
