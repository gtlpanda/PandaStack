// opened-record.mjs - the record that an agent opened one pull request (S2a hunt r3 F1, F2: bind at creation). The
// auto-merge verb merges a PR under autoMerge "all" only when this record is bound to that PR's number and node id.
//
// 1. intent (gate.mjs, PreToolUse): when the gate allows exactly one simple `gh pr create` (isSimpleCreate) in a
//    Claude Code session, it writes a note { state: 'intent' } keyed by the call's tool_use_id. It authorises nothing.
// 2. bind (gate.mjs, PostToolUse of the same tool_use_id): the call succeeded. Its stdout names the PR (a hint only);
//    GitHub must then say that PR is open, from this repository and branch, at a head the gate checked, the only open
//    PR on the branch, and created while this call ran: at or after the intent's own time on GitHub's clock (the
//    intent's local time plus GitHub's Date header minus the local time that answer arrived) minus 5 s, at or before
//    GitHub's time, and within 60 s of it. No duration_ms is read: Claude Code 2.1.354 sends it, older versions may
//    not (S2a hunt r5 F1).
//    The record is created once (bound/<host>/<owner>/<name>/<number>.json) and never replaced.
// 3. PostToolUseFailure, a refusal, or no post hook: the note says why; nothing binds.
//
// Only a plain single `gh pr create` gets the hands-off merge: no pipe, redirect, list, substitution or prefix.
// This machine and this clone only: the files live in the git directory, and anything that can write there, an agent
// included, can write one. It keeps a person's PR from merging by mistake, not an agent set on forging it.
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'
import { spawnSync } from 'node:child_process'
import { safeGit } from './git-env.mjs'

const OID = /^[0-9a-f]{40}$/
const TOOL_USE_ID = /^[A-Za-z0-9_-]{1,128}$/
const MARGIN_MS = 5_000, WINDOW_MS = 60_000

// The clone's real git-common-dir, or null.
function commonDir(dir) {
  const r = safeGit(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  if (!r.ok || !r.stdout.endsWith('\n') || r.stdout.length < 2) return null
  try { return realpathSync(r.stdout.slice(0, -1)) } catch { return null }
}
const openedDir = common => join(common, 'pandastack', 'opened')
const noteFile = (common, id) => join(openedDir(common), 'notes', `${id}.json`)
const boundFile = (common, authority, owner, name, number) => join(openedDir(common), 'bound', authority.toLowerCase(), owner.toLowerCase(), name.toLowerCase(), `${number}.json`)

// Creates file with text, complete, only if it does not exist: written aside, then linked into place (link fails on an
// existing name), so no reader ever sees it empty or half written. 'created' or 'exists'; any other failure throws and
// leaves neither file. writeFileSync, not writeSync: one writeSync may write only part of the text and say so by a count.
export function writeOnce(file, text) {
  mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  const fd = openSync(tmp, 'wx', 0o600)
  try {
    try { writeFileSync(fd, text); fsyncSync(fd) } finally { closeSync(fd) }
    linkSync(tmp, file)
    return 'created'
  } catch (e) { if (e?.code === 'EEXIST') return 'exists'; throw e } finally { unlinkSync(tmp) }
}

// True only for one plain `gh pr create ...`: no other command, pipe, list, redirect, subshell, group, comment,
// substitution, escape or assignment. Quote-aware: anything goes inside '...'; inside "..." no $, ` or \.
export function isSimpleCreate(command) {
  if (typeof command !== 'string') return false
  const words = []
  let word = null, quote = null
  for (const ch of command) {
    if (quote === "'") { if (ch === "'") quote = null; else word += ch; continue }
    if (quote === '"') { if (ch === '"') quote = null; else if ('$`\\'.includes(ch)) return false; else word += ch; continue }
    if (ch === "'" || ch === '"') { quote = ch; word ??= ''; continue }
    if (ch === ' ' || ch === '\t') { if (word !== null) words.push(word); word = null; continue }
    if (';&|<>()$`{}\\#\n\r'.includes(ch)) return false
    word = (word ?? '') + ch
  }
  if (quote !== null) return false
  if (word !== null) words.push(word)
  return words[0] === 'gh' && words[1] === 'pr' && words[2] === 'create'
}

// 'claude' when the hook input's transcript_path is a .jsonl file inside <CLAUDE_CONFIG_DIR or ~/.claude>/projects/.
export function runtimeOf(input, env = process.env) {
  try {
    const projects = realpathSync(join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects')) + sep
    const transcript = realpathSync(String(input?.transcript_path))
    return transcript.startsWith(projects) && transcript.endsWith('.jsonl') ? 'claude' : 'unknown'
  } catch { return 'unknown' }
}

function writeNote(common, note) {
  const file = noteFile(common, note.toolUseId)
  mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 })
  writeFileSync(`${file}.tmp`, `${JSON.stringify({ v: 2, ...note })}\n`, { mode: 0o600 })
  renameSync(`${file}.tmp`, file)
}

// PreToolUse, allow path only. opened: the PRs the gate checked this command for ({ dir, branch, heads }); repoIdOf(dir):
// 'authority/owner/name' of origin. Never throws: a note that cannot be written only leaves the PR to a person.
export function writeIntent(input, opened, repoIdOf) {
  try {
    const id = input?.tool_use_id, command = input?.tool_input?.command
    if (typeof id !== 'string' || !TOOL_USE_ID.test(id) || opened.length === 0) return
    const { dir, branch, heads } = opened[0]
    const common = commonDir(dir), repoId = repoIdOf(dir)
    if (common === null || repoId === null) return
    const runtime = runtimeOf(input)
    const why = runtime !== 'claude' ? 'a runtime the gate cannot name (only Claude Code is bound)'
      : opened.length !== 1 || !isSimpleCreate(command) ? 'not one plain `gh pr create` (no pipe, redirect, list, substitution or prefix): only a plain single gh pr create gets the hands-off merge' : null
    writeNote(common, { toolUseId: id, state: why ? 'dead' : 'intent', ...(why ? { why } : {}), repoId: repoId.toLowerCase(), branch, heads, command, at: new Date().toISOString(), clone: common, runtime })
  } catch { /* no note: a person merges it */ }
}

function ghRead(gh, args) {
  const r = spawnSync(gh, args, { encoding: 'utf8', timeout: 10_000 })
  return r.error || r.status !== 0 || typeof r.stdout !== 'string' ? null : r.stdout
}

// Why the call's PR cannot be bound, or { file, record } to create. note: the intent; input: the PostToolUse input.
function judgeBinding(note, input, gh) {
  if (input.tool_input?.command !== note.command) return 'the post hook was for another command'
  const [authority, owner, name] = note.repoId.split('/')
  const lines = String(input.tool_response?.stdout ?? '').split('\n').map(l => l.trim()).filter(Boolean)
  const hint = /^https:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/([1-9][0-9]{0,8})$/.exec(lines.at(-1) ?? '')
  if (!hint || lines.filter(l => l.includes('/pull/')).length !== 1) return 'the create printed no single PR url as its last line'
  if (`${hint[1]}/${hint[2]}/${hint[3]}`.toLowerCase() !== note.repoId) return `the PR url is not in ${note.repoId}`
  const number = Number(hint[4])
  const raw = ghRead(gh, ['api', '-i', '--hostname', authority, `repos/${owner}/${name}/pulls/${number}`])
  const arrived = Date.now()
  const [head, ...rest] = (raw ?? '').split(/\r?\n\r?\n/)
  const date = Date.parse(/^date:\s*(.+)$/im.exec(head)?.[1] ?? '')
  let pr
  try { pr = /^HTTP\/\S+ 200\b/.test(head) ? JSON.parse(rest.join('\n\n')) : null } catch { pr = null }
  if (pr === null || !Number.isFinite(date)) return `GitHub gave no readable answer for PR ${number}`
  const created = Date.parse(pr.created_at), intended = Date.parse(note.at)
  if (pr.number !== number || typeof pr.node_id !== 'string' || !pr.node_id || pr.state !== 'open') return `PR ${number} is not open as read`
  if (pr.head?.ref !== note.branch || pr.head?.repo?.full_name?.toLowerCase() !== `${owner}/${name}`.toLowerCase() || !note.heads.includes(pr.head?.sha)) return `PR ${number} is not from ${note.branch} at a head the gate checked`
  if (!Number.isFinite(intended) || !Number.isFinite(created)) return 'the intent\'s time or the PR\'s creation time is unknown'
  // The intent on GitHub's clock. date - arrived is at most the true offset (GitHub answered before it arrived), so this
  // is never later than the true start; 5 s covers the second-rounded Date and created_at.
  const started = intended + (date - arrived)
  if (created > date || created < started - MARGIN_MS || created < date - WINDOW_MS) return `PR ${number} was not created while this call ran (created ${pr.created_at}, GitHub time ${new Date(date).toISOString()})`
  const open = ghRead(gh, ['api', '--hostname', authority, `repos/${owner}/${name}/pulls?state=open&head=${encodeURIComponent(`${owner}:${note.branch}`)}`])
  let list
  try { list = JSON.parse(open) } catch { list = null }
  if (!Array.isArray(list) || list.length !== 1 || list[0]?.number !== number) return `PR ${number} is not the only open PR on ${note.branch}`
  return { file: boundFile(note.clone, authority, owner, name, number), record: { v: 2, pr: number, nodeId: pr.node_id, url: hint[0], branch: note.branch, head: pr.head.sha,
    createdAt: pr.created_at, boundAt: new Date(date).toISOString(), clone: note.clone, runtime: note.runtime, toolUseId: note.toolUseId } }
}

// PostToolUse / PostToolUseFailure. Takes the call's intent (single use: renamed away first), then binds it or notes
// why not. Never throws and never prints.
export function afterCreate(input, gh) {
  try {
    const id = input?.tool_use_id, command = input?.tool_input?.command
    if (typeof id !== 'string' || !TOOL_USE_ID.test(id) || typeof command !== 'string' || !/\bpr\b/.test(command) || typeof input.cwd !== 'string') return
    const common = commonDir(input.cwd)
    if (common === null) return
    const file = noteFile(common, id), taken = `${file}.${process.pid}.taken`
    try { renameSync(file, taken) } catch { return }
    let note
    try { note = JSON.parse(readFileSync(taken, 'utf8')) } catch { note = null }
    const dead = why => { writeNote(common, { ...(note ?? { toolUseId: id }), state: 'dead', why }); unlinkSync(taken) }
    if (note?.state !== 'intent' || note.clone !== common || runtimeOf(input) !== 'claude') return dead(note?.why ?? 'not an intent of this clone and runtime')
    if (input.hook_event_name !== 'PostToolUse') return dead('the create failed (PostToolUseFailure)')
    const verdict = judgeBinding(note, input, gh)
    if (typeof verdict === 'string') return dead(verdict)
    writeOnce(verdict.file, `${JSON.stringify(verdict.record)}\n`)
    unlinkSync(taken)
  } catch { /* nothing bound: a person merges it */ }
}

// null when PR pr (node id nodeId) of authority/owner/name has a record bound to it in this clone, written by Claude's
// gate for branch. Else why not, in words, naming what the gate noted for the branch when no record exists.
export function notBoundToAgent(dir, { authority, owner, name, pr, nodeId, branch }) {
  const common = commonDir(dir)
  if (common === null) return 'this clone has no git directory to read an opened-PR record from'
  const file = boundFile(common, authority, owner, name, pr)
  let record
  try { record = JSON.parse(readFileSync(file, 'utf8')) } catch (e) {
    if (e?.code !== 'ENOENT') return `${file} cannot be read`
    return `no record that an agent opened PR ${pr} from this clone: ${lastNote(common, `${authority}/${owner}/${name}`.toLowerCase(), branch)}`
  }
  if (record?.v !== 2 || record.pr !== pr || typeof record.head !== 'string' || !OID.test(record.head)) return `${file} is not an opened-PR record`
  if (record.nodeId !== nodeId) return `${file} is bound to another pull request (${record.nodeId})`
  if (record.branch !== branch) return `${file} was bound for ${record.branch}, and the PR is from ${branch}`
  if (record.clone !== common) return `${file} was written by another clone (${record.clone})`
  if (record.runtime !== 'claude') return `${file} was written by a runtime the gate cannot name (${record.runtime})`
  return null
}

// What the gate last noted for this repository and branch, in words.
function lastNote(common, repoId, branch) {
  let last = null
  try {
    for (const f of readdirSync(join(openedDir(common), 'notes'))) {
      if (!f.endsWith('.json')) continue
      try { const n = JSON.parse(readFileSync(join(openedDir(common), 'notes', f), 'utf8')); if (n.repoId === repoId && n.branch === branch && !(last?.at > n.at)) last = n } catch { /* skip */ }
    }
  } catch { /* no notes */ }
  if (last === null) return `the gate noted no \`gh pr create\` of ${branch} here, so a person opened it or the gate did not run: a person merges it`
  if (last.state === 'intent') return `the gate saw the create of ${branch} at ${last.at} but it was never bound: the gate's PostToolUse hook did not run (is it registered in settings.json?)`
  return `the gate saw the create of ${branch} at ${last.at} and did not bind it: ${last.why}`
}
