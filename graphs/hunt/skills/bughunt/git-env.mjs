// git-env.mjs - the one way hunt code runs git against a named repo. Every inherited GIT_* variable is
// dropped (a hook's GIT_DIR or GIT_INDEX_FILE, pathspec switches, config pointers, any variable a later
// git adds), and the user and system config files are not read. So nothing the caller inherited can aim
// `git -C repo` at another repository or change how a path is matched.
import { spawnSync } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { buildEnv } from '../../../build/skills/build-app/driver/proc.mjs'

export function gitEnv() {
  const env = buildEnv()
  for (const k of Object.keys(env)) if (k.startsWith('GIT_')) delete env[k]
  // LC_ALL=C: git's messages are never translated; callers classify by exit status, never by text.
  // GIT_NO_LAZY_FETCH: in a partial clone a missing object is an error, never a fetch from the promisor remote, so a
  // status read never touches the network. An explicit `git fetch` is unaffected.
  return { ...env, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_LAZY_FETCH: '1' }
}

// The repo's own hooks and fsmonitor never run; replacement refs are ignored; pathspecs are literal.
const SAFE_GIT = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false']
const FIXED = [...SAFE_GIT, '--no-replace-objects', '--literal-pathspecs']

// git -C repo with the fixed flags and the scrubbed env. Returns { ok, status, stdout, error } and never
// throws (a NUL in an argument, which spawnSync rejects, is a failure too); stdout is a Buffer with raw: true,
// else a string; error carries git's own message on a failure.
// A repo that is not absolute never reaches git: `git -C ''` would read whatever repo holds the cwd.
// Without the user's config, a repo that needs safe.directory (owned by another user) is refused.
export function safeGit(repo, args, { raw = false, timeout = 15_000 } = {}) {
  const empty = raw ? Buffer.alloc(0) : ''
  if (typeof repo !== 'string' || !isAbsolute(repo)) return { ok: false, status: null, stdout: empty, error: 'git needs an absolute repo path' }
  let r
  try { r = spawnSync('git', ['-C', repo, ...FIXED, ...args], { env: gitEnv(), encoding: raw ? 'buffer' : 'utf8', maxBuffer: 32 * 1024 * 1024, timeout }) }
  catch (e) { return { ok: false, status: null, stdout: empty, error: String(e?.message || e) } }
  const ok = !r.error && r.status === 0
  const error = r.error ? String(r.error.message || r.error) : ok ? null : String(r.stderr ?? '').trim().slice(0, 500) || `git exited ${r.status}`
  return { ok, status: r.status, stdout: r.stdout ?? empty, error }
}

// One word of a command printed for a person to run.
export const shellQuote = s => `'${s.replace(/'/g, "'\\''")}'`
