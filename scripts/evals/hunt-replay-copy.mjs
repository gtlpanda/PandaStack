// Private copies for a hunt replay. The sources are only read: each copy has its own objects, refs and index, and only
// installed packages are linked, as a normal hunt links them.
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, symlinkSync } from 'node:fs'
import { cp } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { throughCommittedLink } from '../../graphs/hunt/skills/bughunt/evidence.mjs'
import { gitEnv } from '../../graphs/hunt/skills/bughunt/git-env.mjs'

export const REPLAY_BRANCH = 'replay', REPLAY_BASE = 'replay-base'
const GIT_TIMEOUT_MS = 10 * 60_000 // a large repository on a slow disk

function git(dir, ...args) {
  const result = spawnSync('git', ['-C', dir, '-c', 'core.hooksPath=/dev/null', ...args],
    { env: gitEnv(), encoding: 'utf8', timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 })
  if (result.error || result.status !== 0) {
    throw new Error(`Copying a repository failed at git ${args[0]}: ${result.error?.message ?? result.stderr.trim()}`)
  }
  return result.stdout
}

// The whole history, because hunt intake looks for the merge-base. Git links the unchanging object files where it can,
// so a copy costs almost nothing until files are checked out, and copies them from another disk. With --local it would
// fail there instead.
function clone(common, dir) {
  git(dirname(dir), 'clone', '--quiet', '--no-checkout', '--no-tags', '--template=', '--', common, dir)
  git(dir, 'remote', 'remove', 'origin')
}

/** One PandaStack version, checked out at the commit the plan pinned. */
export function copyVersion({ common, revision }, dir) {
  clone(common, dir)
  git(dir, 'checkout', '--quiet', '--detach', revision)
}

/**
 * The hunted repository, with a branch for the hunted commit and one for its merge-base. Nothing is checked out: the
 * hunt makes its own analysis tree. HEAD is at the merge-base, so an empty folder is not read as uncommitted work. The
 * branch that came with the clone goes first: Git keeps no `replay` beside a `replay/fix`.
 */
export function copyHunted({ root, common }, { head, mergeBase }, dir) {
  clone(common, dir)
  git(dir, 'update-ref', '--no-deref', 'HEAD', mergeBase)
  for (const ref of git(dir, 'for-each-ref', '--format=%(refname)').split('\n').filter(Boolean)) git(dir, 'update-ref', '-d', ref)
  git(dir, 'update-ref', `refs/heads/${REPLAY_BRANCH}`, head)
  git(dir, 'update-ref', `refs/heads/${REPLAY_BASE}`, mergeBase)
  // A package tracked inside node_modules comes with the link to that folder.
  const manifests = git(dir, 'ls-tree', '-r', '-z', '--name-only', head).split('\0')
    .filter(path => path.endsWith('/package.json') && !path.split('/').includes('node_modules'))
  for (const folder of new Set(['.', ...manifests.map(dirname)])) {
    const installed = join(root, folder, 'node_modules')
    // The copy no longer shows which links came with a commit, and a normal hunt follows none of those.
    if (!existsSync(installed) || throughCommittedLink(root, installed)) continue
    mkdirSync(join(dir, folder), { recursive: true })
    symlinkSync(installed, join(dir, folder, 'node_modules'))
  }
}

/** Gives back the permissions a step took from its own files and folders. Links are not followed: they lead to the shared packages. */
export function unlock(path) {
  const stat = lstatSync(path), needed = stat.isDirectory() ? 0o700 : stat.isFile() ? 0o400 : 0
  if ((stat.mode & needed) !== needed) chmodSync(path, stat.mode | needed)
  if (stat.isDirectory()) for (const name of readdirSync(path)) unlock(join(path, name))
}

/** Saves what a step left. A pipe or a socket has nothing to save. Not cpSync: it ends the process at a folder it cannot read. */
export async function saveFiles(from, to) {
  unlock(from)
  await cp(from, to, { recursive: true, verbatimSymlinks: true, filter: path => {
    const stat = lstatSync(path)
    return stat.isFile() || stat.isDirectory() || stat.isSymbolicLink()
  } })
}
