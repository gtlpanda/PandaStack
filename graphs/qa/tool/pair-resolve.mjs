// Pin the reported and main commit IDs before running either build.
import { lstatSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { safeGit } from '../../hunt/skills/bughunt/git-env.mjs'

const reportedPattern = /^[a-f0-9]{7,64}$/
const defaultMain = 'refs/remotes/origin/main'
const fullHistory = ['--shallow-file', '']
const unknown = reason => ({ ok: false, verdict: 'UNKNOWN_REPORTED_BUILD', reason })
const inconclusive = reason => ({ ok: false, verdict: 'INCONCLUSIVE', reason })

function isComplete(repo) {
  const shallow = safeGit(repo, ['rev-parse', '--is-shallow-repository'])
  return shallow.ok && shallow.stdout.trim() === 'false'
}

function historyRelation(repo, reported, main) {
  if (!isComplete(repo)) return 'unknown'

  // The walks must use real parents even if a shallow file appears between Git reads.
  // A missing parent then fails the walk instead of silently truncating it.
  const ancestry = safeGit(repo, [...fullHistory, 'merge-base', '--is-ancestor', reported, main])
  if (ancestry.ok) return isComplete(repo) ? 'yes' : 'unknown'
  if (ancestry.status !== 1) return 'unknown'

  const common = safeGit(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  const directory = common.stdout.replace(/\n$/, '')
  if (!common.ok || !isAbsolute(directory)) return 'unknown'
  try {
    if (lstatSync(join(directory, 'info/grafts'), { throwIfNoEntry: false })) return 'unknown'
  } catch {
    return 'unknown'
  }

  const walk = safeGit(repo, [...fullHistory, 'rev-list', '--count', main])
  return walk.ok && isComplete(repo) ? 'no' : 'unknown'
}

function mainCommit(repo, main) {
  let revision = main
  if (main === defaultMain) {
    const exact = safeGit(repo, ['show-ref', '--verify', '--hash', '--', main])
    if (!exact.ok) return null
    revision = exact.stdout.trim()
  }
  const lookup = safeGit(repo, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${revision}^{commit}`])
  return lookup.ok ? lookup.stdout.trim() : null
}

export function resolvePair(options) {
  const { repo, reported, main = defaultMain } = options ?? {}
  if (typeof reported !== 'string' || !reportedPattern.test(reported)) {
    return unknown('The reported build needs a 7–64 character lowercase hexadecimal commit ID.')
  }
  if (typeof main !== 'string' || !main || main.startsWith('-') || main.includes('\0')) {
    return inconclusive('Invalid main revision.')
  }
  if (!safeGit(repo, ['rev-parse', '--git-dir']).ok) return inconclusive('Cannot read the Git repository.')

  const lookup = safeGit(repo, ['rev-parse', '--verify', '--quiet', reported])
  if (!lookup.ok) return unknown('The reported build commit ID is missing or ambiguous.')
  const reportedId = lookup.stdout.trim()
  if (!reportedId.startsWith(reported)) return unknown('The reported prefix resolved to a different ref.')

  // Check the object namespace independently of ref resolution and Git's type preferences.
  const objects = safeGit(repo, ['rev-parse', '--disambiguate=' + reported])
  if (!objects.ok || objects.stdout.trim() !== reportedId) {
    return unknown('The reported build commit ID is missing or ambiguous.')
  }
  const type = safeGit(repo, ['cat-file', '-t', reportedId])
  if (!type.ok || type.stdout.trim() !== 'commit') return unknown('The reported ID must name a commit object.')

  const mainId = mainCommit(repo, main)
  if (!mainId) return inconclusive(`Cannot resolve main revision ${main}.`)
  if (reportedId === mainId) return inconclusive('The reported build and main are the same commit.')
  return { ok: true, reported: reportedId, main: mainId, onMainLine: historyRelation(repo, reportedId, mainId) }
}
