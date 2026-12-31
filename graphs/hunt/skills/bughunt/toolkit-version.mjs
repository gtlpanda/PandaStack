// toolkit-version.mjs - which PandaStack a native hunt ran with: {commit, localEdits}, or null when that is not known.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { safeGit } from './git-env.mjs'

const ask = (root, args) => safeGit(root, ['--no-optional-locks', ...args], { timeout: 5_000 }) // never writes the index

/**
 * Asked at the end of a run. `since` is when this process started (ms): it loaded its code then, and each step reads its
 * instructions when it starts. So a checkout that moved after `since` is no one commit, and the answer is null.
 * `localEdits`: a tracked file differs from the commit now. Untracked files, and edits undone before the end, do not count.
 */
export function toolkitVersion(root, since) {
  // A copy without its own .git would be answered with the commit of a repository around it.
  if (!existsSync(join(root, '.git'))) return null
  const status = ask(root, ['status', '--porcelain=v2', '--branch', '--untracked-files=no'])
  const commit = status.ok && /^# branch\.oid ([a-f0-9]{40}|[a-f0-9]{64})$/m.exec(status.stdout)?.[1]
  if (!commit) return null
  // The newest entry of HEAD's reflog: the commit and the second it was checked out in, which must be over before `since`.
  // Without an entry that time is not known.
  const [, at, moved] = /^([a-f0-9]+) HEAD@\{(\d+)\}$/m.exec(ask(root, ['log', '-g', '-1', '--no-show-signature', '--date=unix', '--format=%H %gd', 'HEAD']).stdout) ?? []
  return at === commit && (Number(moved) + 1) * 1000 <= since ? { commit, localEdits: /^[^#\n]/m.test(status.stdout) } : null
}
