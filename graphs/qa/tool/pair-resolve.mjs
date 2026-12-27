// Pin the reported and main commit IDs before running either build.
import { lstatSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { safeGit } from '../../hunt/skills/bughunt/git-env.mjs'
import { commitOf } from '../../hunt/skills/bughunt/review-status.mjs'

const reportedPattern = /^[a-f0-9]{7,64}$/
const unknown = reason => ({ ok: false, verdict: 'UNKNOWN_REPORTED_BUILD', reason })
const inconclusive = reason => ({ ok: false, verdict: 'INCONCLUSIVE', reason })

function historyRelation(repo, reported, main) {
  const ancestry = safeGit(repo, ['merge-base', '--is-ancestor', reported, main])
  if (ancestry.ok) return 'yes'
  if (ancestry.status !== 1) return 'unknown'

  const shallow = safeGit(repo, ['rev-parse', '--is-shallow-repository'])
  if (!shallow.ok || shallow.stdout.trim() !== 'false') return 'unknown'

  const common = safeGit(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  const directory = common.stdout.replace(/\n$/, '')
  if (!common.ok || !isAbsolute(directory)) return 'unknown'
  try {
    if (lstatSync(join(directory, 'info/grafts'), { throwIfNoEntry: false })) return 'unknown'
  } catch {
    return 'unknown'
  }

  return safeGit(repo, ['rev-list', '--count', main]).ok ? 'no' : 'unknown'
}

export function resolvePair(options) {
  const { repo, reported, main = 'origin/main' } = options ?? {}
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

  const mainId = commitOf(repo, main)
  if (!mainId) return inconclusive(`Cannot resolve main revision ${main}.`)
  if (reportedId === mainId) return inconclusive('The reported build and main are the same commit.')
  return { ok: true, reported: reportedId, main: mainId, onMainLine: historyRelation(repo, reportedId, mainId) }
}
