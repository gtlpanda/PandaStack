// The end of a build, once every slice has landed: one QA pass over the whole
// integration branch (the QA graph, in a headless session), then the branch is
// pushed and one pull request opened for the human. The driver, never a
// session, pushes; production deploys are never part of it.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { git, run } from './proc.mjs'
import { sliceState } from '../../../../../core/skills/backlog/backlog.mjs'

// The branch the PR goes to: origin's default branch, else main, else master.
export function defaultBase(repo) {
  const head = git(repo, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])
  if (head.ok && head.stdout.trim()) return head.stdout.trim().replace(/^origin\//, '')
  if (git(repo, ['rev-parse', '--verify', '-q', 'refs/heads/main']).ok) return 'main'
  return 'master'
}

// What the final QA session is told. It reports through reportFile, and its
// only commit subject is "final: QA fixes".
export function finalQaPrompt({ repo, base, reportFile, configDir }) {
  return [
    'Final QA pass of an unattended /build-app build. These instructions are your opt-in to the Workflow tool for this one run.',
    `1. Run the QA graph once: the Workflow tool with name "harness-repair" (if that name is not found, scriptPath ${join(configDir, 'workflows', 'harness-repair.js')}), args {"repo": ${JSON.stringify(repo)}, "base": ${JSON.stringify(base)}, "maxFixRounds": 3, "knownStuckSigs": []}.`,
    `2. Write the ledger it returns, as JSON, to ${reportFile}.\n   (That one file inside .git is open to the Write tool; nothing else in .git is.)`,
    `3. On status done with a non-empty touched list: run bash ${join(configDir, 'skills', 'verify', 'verify.sh')}; only when its last line is VERIFY: PASS, commit exactly the touched files with the subject "final: QA fixes" and the fixed list in the body.`,
    '4. On any other status, commit nothing. Never push, never switch branches, never ask a question. Then stop.',
  ].join('\n')
}

// /dev-style report from the QA ledger the session wrote, or null.
export function qaReport(file) {
  if (!existsSync(file)) return null
  try {
    const l = JSON.parse(readFileSync(file, 'utf8'))
    return { status: typeof l.status === 'string' ? l.status : null, reason: typeof l.reason === 'string' ? l.reason : '', questions: [] }
  } catch {
    return null
  }
}

// The hunt session's prompt and its PR paragraph live with the hunt (land.mjs), shared with autobuild.
export { bughuntPrompt, bughuntLine } from '../../../../hunt/skills/bughunt/land.mjs'

// `backend` is the provider that built it, so the text never claims a Claude session for a Codex build.
export function prBody(backlog, ledger, qaLine, huntLine = null, backend = 'claude') {
  const codex = backend === 'codex'
  const rows = backlog.slices.map(s => {
    const st = sliceState(ledger, s.id)
    return `- **${s.id}** ${s.title}: ${s.acceptance.length} criteria${st.reasons.length ? `, ${st.reasons.length} earlier attempt(s)` : ''}${st.declinedBy ? `; landed outside this build after ${st.declinedBy.join(', ')} declined it` : ''}`
  })
  return [
    codex
      ? `Built unattended by \`/build-app\` on Codex from \`docs/backlog.json\` (${backlog.slices.length} slices), one fresh Codex session per slice.`
      : `Built unattended by \`/build-app\` from \`docs/backlog.json\` (${backlog.slices.length} slices), one fresh \`/dev --slice\` session per slice.`,
    'Each slice landed only after the driver\'s own checks: every commit `S<n>: `-prefixed, a clean tree, no frozen test changed, and its own verify passing.',
    ...(backlog.slices.some(s => sliceState(ledger, s.id).declinedBy) ? ['A slice marked "landed outside this build" is the exception: this build ran neither its session nor those checks.'] : []),
    '',
    '## Slices',
    ...rows,
    '',
    '## Final QA',
    qaLine,
    '',
    ...(huntLine ? ['## Bug hunt', huntLine, ''] : []),
    'Review it before merging: nothing here is merged or deployed automatically.',
    '',
    codex ? 'Built by /build-app on Codex.' : '🤖 Generated with [Claude Code](https://claude.com/claude-code)',
  ].join('\n')
}

// Pushes the integration branch and returns the open PR's URL, creating the PR
// when there is none. Throws with the reason. After a stop nothing more is pushed and no PR is
// opened: that error has `stopped`.
export async function pushAndOpenPr({ repo, integration, base, gh, title, body, draft = false, stopRequested = async () => false }) {
  if (!git(repo, ['remote', 'get-url', 'origin']).ok) throw new Error('the repo has no origin remote')
  const unlessStopped = async done => { if (await stopRequested()) throw Object.assign(new Error(done), { stopped: true }) }
  await unlessStopped('nothing was pushed')
  const push = git(repo, ['push', '-q', '-u', 'origin', integration], { timeoutMs: 10 * 60_000, ownGroup: false })
  if (!push.ok) throw new Error(`git push failed: ${push.out.trim().slice(0, 500)}`)
  const noPr = `${integration} was pushed, and no PR was opened`
  await unlessStopped(noPr)
  const open = run(gh, ['pr', 'list', '--head', integration, '--state', 'open', '--json', draft ? 'url,isDraft' : 'url', ...(draft ? [] : ['--jq', '.[0].url'])], { cwd: repo, timeoutMs: 120_000 })
  if (draft) {
    if (!open.ok) throw new Error('could not inspect existing draft PRs; review remains pending')
    let prs
    try { prs = JSON.parse(open.stdout) } catch { throw new Error('could not read existing draft PRs; review remains pending') }
    if (!Array.isArray(prs) || prs.length > 1) throw new Error('could not identify one draft PR; review remains pending')
    if (prs.length) {
      if (prs[0].isDraft !== true || typeof prs[0].url !== 'string' || !/^https?:\/\//.test(prs[0].url)) throw new Error('the existing PR is not a verified draft; review remains pending')
      return prs[0].url
    }
  } else if (open.ok && open.stdout.trim()) return open.stdout.trim()
  await unlessStopped(noPr)
  const made = run(gh, ['pr', 'create', ...(draft ? ['--draft'] : []), '--base', base, '--head', integration, '--title', title, '--body', body], { cwd: repo, timeoutMs: 120_000 })
  const url = made.stdout.trim().split('\n').pop() || ''
  if (!made.ok || !/^https?:\/\//.test(url)) throw new Error(`gh pr create failed: ${made.out.trim().slice(0, 500)}`)
  return url
}
