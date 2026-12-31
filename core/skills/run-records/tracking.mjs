// Observation only: storage failures must never change runner execution.
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { realpathSync, lstatSync, statSync } from 'node:fs'
import { resolve, dirname, basename, join, relative, isAbsolute, sep } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createRun } from './records.mjs'
import { createRunStore } from './store.mjs'

const context = new AsyncLocalStorage()
export const currentRunId = () => context.getStore() ?? null
const warn = reason => {
  try { process.stderr.write(`PandaStack: run tracking unavailable${reason ? ` (${reason})` : ''}; execution continues.\n`) } catch {}
}
function git(repo, ...args) {
  // repositoryAbsent compares Git's own words, so Git must not translate them.
  const env = { ...process.env, LC_ALL: 'C' }
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 3000, maxBuffer: 8192, env })
}
function gitPath(repo, ...args) {
  const output = git(repo, ...args)
  // A pathname may itself end in LF, CR, tab or space. Only Git's final LF
  // belongs to the protocol, and missing termination is indeterminate.
  if (!output.endsWith('\n')) throw Error('Invalid Git path output')
  return output.slice(0, -1)
}
function revision(repo) {
  try { return git(repo, 'rev-parse', '--verify', 'HEAD').trim() } catch { return null }
}

function parentsOf(directory) {
  const parent = dirname(directory)
  return parent === directory ? [] : [parent, ...parentsOf(parent)]
}

function repositoryAbsent(directory, error) {
  const parents = parentsOf(directory)
  // Only a complete ordinary absence diagnostic permits fallback. Other
  // failures may contain these words in a filename or additional diagnostics.
  // Git has two: it looked up to the root, or it stopped at the edge of a
  // mounted file system and names the parent directory outside it.
  const absence = [
    'fatal: not a git repository (or any of the parent directories): .git\n',
    ...parents.map(parent => `fatal: not a git repository (or any parent up to mount point ${parent})\n` +
      'Stopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).\n'),
  ]
  if (error.status !== 128 || !absence.includes(String(error.stderr))) return false
  // Failed controlled discovery cannot prove absence. Successful discovery is
  // still authoritative, and the caller's environment is never changed.
  if (['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_CEILING_DIRECTORIES',
    'GIT_DISCOVERY_ACROSS_FILESYSTEM'].some(key => process.env[key] !== undefined)) return false
  for (const ancestor of [directory, ...parents]) {
    try { lstatSync(join(ancestor, '.git')); return false }
    catch (failure) { if (failure.code !== 'ENOENT') throw failure }
  }
  // lstat notices broken symlinks too; only absent entries all the way to
  // the filesystem root allow the canonical supplied-directory fallback.
  return true
}

function placementRoot(directory) {
  let root
  try { root = gitPath(directory, 'rev-parse', '--show-toplevel') }
  catch (error) {
    // Only a known non-Git directory gets the supplied-directory fallback.
    // Permission, timeout and invalid repository failures are indeterminate.
    if (repositoryAbsent(directory, error)) {
      return { root: directory, namespace: null }
    }
    throw error
  }
  const owner = realpathSync(gitPath(directory, 'rev-parse', '--absolute-git-dir'))
  // Trust the metadata owner, never a caller-created namespace symlink target.
  return { root: realpathSync(root), namespace: join(owner, 'pandastack-runs') }
}

function prospectiveDirectory(directory) {
  const suffix = []
  let ancestor = directory
  for (;;) {
    try { lstatSync(ancestor); break }
    catch (error) {
      if (error.code !== 'ENOENT' || dirname(ancestor) === ancestor) throw error
      suffix.unshift(basename(ancestor))
      ancestor = dirname(ancestor)
    }
  }
  // Broken/looping symlinks and non-directory ancestors must not be mistaken
  // for a missing suffix. All checks happen before the store can create paths.
  const canonical = realpathSync(ancestor)
  if (!statSync(canonical).isDirectory()) throw Error('Invalid tracking ancestor')
  return resolve(canonical, ...suffix)
}

function contains(root, candidate) {
  const path = relative(root, candidate)
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path))
}

// One folder can have many paths: another letter case on most macOS volumes and on Windows drives in WSL, or a
// second mount. Its device and inode are the same. As plain numbers, large ones would lose digits.
function identity(path, stat = statSync) {
  try {
    const { dev, ino } = stat(path, { bigint: true })
    if (ino) return `${dev}:${ino}`
  } catch (error) {
    if (error.code === 'ENOENT') return null
  }
  throw unidentified()
}
const unidentified = () => Object.assign(Error('Unidentified folder'), { reason: 'cannot identify the store folder' })
function knownIdentity(path) {
  const known = identity(path)
  if (known === null) throw unidentified()
  return known
}

// The candidate and every folder above it, each with its identity. Only the first ones may not exist yet.
function identifiedFolders(candidate) {
  let exists = false
  return [candidate, ...parentsOf(candidate)].map(path => {
    const id = exists ? knownIdentity(path) : identity(path)
    exists ||= id !== null
    return { path, id }
  })
}

// The allowed namespace is a direct child of the Git metadata folder. Under another spelling it must exist to be
// recognised. lstat: a namespace that is a link has the identity of the link, never of its target.
function inNamespace(folders, namespace) {
  const owner = knownIdentity(dirname(namespace)), allowed = identity(namespace, lstatSync)
  return folders.some(({ path, id }, index) => folders[index + 1]?.id === owner &&
    (basename(path) === basename(namespace) || (id !== null && id === allowed)))
}

// Returns whether the folder exists.
function checkPlacement(directory, roots) {
  const candidate = prospectiveDirectory(directory)
  const folders = identifiedFolders(candidate)
  const allowed = roots.filter(({ namespace }) => namespace)
    .map(({ namespace }) => inNamespace(folders, namespace) || contains(namespace, candidate))
  const inside = roots.map(({ root }) => {
    const id = knownIdentity(root)
    return folders.some(folder => folder.id === id) || contains(root, candidate)
  })
  if (inside.includes(true) && !allowed.includes(true)) throw Error('Tracking inside worktree')
  return folders[0].id !== null
}

function openManagedStore(options, { id, repo, runnerRoot }) {
  const roots = [placementRoot(repo), placementRoot(runnerRoot)]
  const selected = options.storeDir ?? process.env.PANDASTACK_RUNS_DIR ??
    gitPath(repo, 'rev-parse', '--path-format=absolute', '--git-path', 'pandastack-runs')
  if (typeof selected !== 'string' || !selected || selected.includes('\0')) throw Error('Invalid tracking directory')
  // Match the store's lexical normalization, but keep its original no-follow path.
  const directory = resolve(selected)
  const exists = checkPlacement(directory, roots)
  // Records go into folders of the store, and one of these can be the project itself.
  for (const folder of ['runs', 'events', join('events', id)]) checkPlacement(join(directory, folder), roots)
  const store = createRunStore(directory)
  if (!exists) {
    // A folder has no identity before it exists, so check the new one before it gets a record.
    store.createDirectory()
    checkPlacement(directory, roots)
  }
  return store
}

export async function withTrackedRun(options, work) {
  let store, id, warned = false
  const warning = reason => { if (!warned) { warned = true; warn(reason) } }
  const event = (type, exitCode) => store.appendEvent({ schemaVersion: 1, id: randomUUID(), runId: id, type, at: new Date().toISOString(), exitCode })
  try {
    const repo = realpathSync(resolve(options.repo))
    const runnerRoot = realpathSync(resolve(options.runnerRoot))
    id = options.runId ?? randomUUID()
    const run = createRun({ id, repo, runnerRoot, revision: revision(repo), runnerRevision: revision(runnerRoot),
      workflow: options.workflow, backend: options.backend, settings: options.settings,
      parentRunId: options.parentRunId === undefined ? currentRunId() : options.parentRunId, startedAt: new Date().toISOString() })
    store = openManagedStore(options, run)
    // A caller-supplied ID cannot resume an earlier invocation, even in the same millisecond.
    if (!store.putRun(run).created) throw Error('Existing invocation')
    event('started', null)
  } catch (error) { store = null; id = null; warning(error.reason) }
  return context.run(id, async () => {
    let code
    try { code = await work() }
    catch (error) {
      if (store) { try { event('failed', 1) } catch { warning() } }
      throw error
    }
    if (store) {
      try { event(code === 0 ? 'finished' : code === 130 ? 'cancelled' : 'failed', code) }
      catch { warning() }
    }
    return code
  })
}
