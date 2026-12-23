// Cooperative, single-writer /dev guard. Compare actual worktree bytes, not
// HEAD or a model's touched list. Never stage, reset or follow project links.
import * as fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

function check(ok, message) {
  if (!ok) throw Error(message)
}

function git(cwd, args, input) {
  const r = spawnSync('git', args, { cwd, input, encoding: 'utf8', maxBuffer: 64 << 20 })
  check(r.status === 0 || (input && r.status === 1), 'scope Git query failed')
  return r.stdout
}

function location(repo) {
  const root = fs.realpathSync(repo)
  check(git(root, ['rev-parse', '--show-toplevel']) === root + '\n', 'expected repo root')
  const gitDir = git(root, ['rev-parse', '--absolute-git-dir']).slice(0, -1)
  const parent = join(gitDir, 'harness-dev')
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 })
  check(fs.lstatSync(parent).isDirectory(), 'unsafe state directory')
  return { root, dir: join(parent, 'scope-active') }
}

const buffer = Buffer.allocUnsafe(65536)
function hash(file) {
  const digest = createHash('sha256'), fd = fs.openSync(file, 'r')
  try {
    let n
    while ((n = fs.readSync(fd, buffer)) > 0) digest.update(buffer.subarray(0, n))
    return digest.digest('hex')
  } finally { fs.closeSync(fd) }
}

function inventory({ root, dir, tracked }, before) {
  const rules = join(dir, 'rules'), entries = new Map(), indexed = new Set(tracked)
  let count = 0, bytes = 0
  const limit = 256 * 1024 ** 2
  function walk(base) {
    for (const name of fs.readdirSync(join(root, base))) {
      if (!base && name === '.git') continue
      const p = join(base, name), path = join(root, p), st = fs.lstatSync(path)
      const type = st.isDirectory() ? 'dir' : st.isFile() ? 'file' : st.isSymbolicLink() ? 'link' : null
      check(type && name !== '.git', 'unsupported scope entry: ' + p)
      entries.set(p, { type, mode: st.mode & 0o7777 })
      if (type === 'dir') walk(p)
    }
  }
  walk('')
  // Only repository rules count. Isolate info/exclude and disable global excludes.
  const tree = before ? rules : root
  // The original index wins over pattern matches, even after a staged deletion.
  // check-ignore rejects literal magic on some Git versions. ./ prevents leading colon magic.
  const paths = Array.from(entries, ([p, e]) => './' + p + (e.type === 'dir' ? '/' : ''))
  const ignored = new Set(paths.length ? git(tree, ['--git-dir=' + join(rules, '.git'),
    '--work-tree=' + tree, '-c', 'core.excludesFile=/dev/null',
    'check-ignore', '--no-index', '-z', '--stdin'], paths.join('\0') + '\0').split('\0') : [])
  for (const [p, e] of entries) {
    const path = join(root, p)
    e.ignored = before?.get(p)?.ignored ?? (!indexed.has(p) &&
      (basename(p) !== '.gitignore' || entries.get(dirname(p))?.ignored === true) &&
      ignored.has('./' + p + (e.type === 'dir' ? '/' : '')))
    if (!before && !e.ignored) {
      if (e.type === 'file') bytes += fs.statSync(path).size
      check(++count <= 50000 && bytes <= limit, 'scope snapshot exceeds limit')
    }
    if (e.type === 'link') e.target = fs.readlinkSync(path)
    if (e.type === 'file') {
      if (!before && !e.ignored) {
        const copy = join(dir, basename(p) === '.gitignore' ? 'rules' : 'copies', p)
        fs.mkdirSync(dirname(copy), { recursive: true })
        fs.copyFileSync(path, copy)
      }
      e.hash = hash(path)
    }
  }
  return entries
}

export function snapshot(repo, files) {
  const { root, dir } = location(repo)
  check(Array.isArray(files) && files.length, 'missing scope')
  for (const p of files) {
    check(typeof p === 'string' && !/[\\*?[\]{}\x00-\x1f]/.test(p) &&
      p.split('/').every(s => s && !['.', '..', '.git'].includes(s)), 'invalid scope path')
    let path = root
    for (const part of p.split('/')) {
      path = join(path, part)
      const st = fs.lstatSync(path, { throwIfNoEntry: false })
      check(!st || (path === join(root, p) ? st.isFile() && st.nlink === 1 : st.isDirectory()), 'unsafe scope: ' + p)
    }
  }
  // Publish only complete snapshots. A reused PID delays cleanup, never steals a lock.
  check(!fs.existsSync(dir), 'scope already active')
  const parent = dirname(dir)
  for (const name of fs.readdirSync(parent)) {
    const match = /^scope-building-([1-9]\d*)-[a-f0-9-]{36}$/.exec(name)
    if (!match) continue
    try { process.kill(Number(match[1]), 0) } catch (e) {
      if (e.code === 'ESRCH') fs.rmSync(join(parent, name), { recursive: true, force: true })
    }
  }
  const staging = join(parent, 'scope-building-' + process.pid + '-' + randomUUID())
  fs.mkdirSync(staging, { mode: 0o700 })
  try {
    git(staging, ['init', '-q', '--template=', join(staging, 'rules')])
    const token = randomUUID(), tracked = git(root, ['ls-files', '-z']).split('\0')
    const state = { root, dir, files, token, tracked }
    const entries = [...inventory({ ...state, dir: staging })]
    fs.writeFileSync(join(staging, 'snapshot.json'), JSON.stringify({ ...state, entries }), { mode: 0o600 })
    fs.renameSync(staging, dir)
    return { token }
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true })
    throw error
  }
}

export function verify(repo, token) {
  const { root, dir } = location(repo)
  const state = JSON.parse(fs.readFileSync(join(dir, 'snapshot.json')))
  check(state.root === root && state.dir === dir && token === state.token, 'wrong scope snapshot')
  const before = new Map(state.entries), after = inventory(state, before)
  const violations = [], ignored = []
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  for (const p of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(p), b = after.get(p)
    if (same(a, b) || (!a && b.type === 'dir') || (!b && a.type === 'dir')) continue
    if ((a ?? b).ignored) ignored.push(p)
    else if (!state.files.includes(p) || (b && b.type !== 'file')) violations.push(p)
  }
  const log = join(dir, 'violations.json')
  const reported = [...new Set([...(fs.existsSync(log) ? JSON.parse(fs.readFileSync(log)) : []), ...violations])]
  try {
    fs.writeFileSync(log + '.tmp', JSON.stringify(reported))
    fs.renameSync(log + '.tmp', log)
    repair(state, before, after, violations, same)
    fs.rmSync(dir, { recursive: true })
    return { token, violations: reported, ignored }
  } catch (error) { throw Object.assign(error, { violations: reported }) }
}

function repair(state, before, after, violations, same) {
  const { root, dir } = state
  // Plan all targets and missing parents before touching the worktree.
  const restore = new Set(violations), subtrees = new Set()
  const backup = p => join(dir, basename(p) === '.gitignore' ? 'rules' : 'copies', p)
  for (const p of violations) {
    const a = before.get(p), b = after.get(p)
    if (a?.type === 'file') check(fs.lstatSync(backup(p)).isFile() && hash(backup(p)) === a.hash, 'bad backup: ' + p)
    if (b?.type === 'dir' && a && a.type !== 'dir') subtrees.add(p)
    if (a?.type === 'dir' && b?.type === 'dir' && process.getuid() !== 0)
      check(fs.lstatSync(join(root, p)).uid === process.getuid(), 'cannot chmod: ' + p)
    let parent = dirname(p)
    for (let d = dirname(p); d !== '.'; d = dirname(d)) {
      if (!after.has(d)) restore.add(d)
      if (parent === d && after.get(d)?.type !== 'dir') parent = dirname(d)
      check(!after.has(d) || after.get(d).type === 'dir' || violations.includes(d), 'unsafe restore parent: ' + d)
    }
    fs.accessSync(join(root, parent), fs.constants.W_OK | fs.constants.X_OK)
  }
  if (subtrees.size) for (const [p, entry] of after) {
    if (entry.type !== 'dir') continue
    for (let d = p; d !== '.'; d = dirname(d)) {
      if (subtrees.has(d)) {
        fs.accessSync(join(root, p), fs.constants.W_OK | fs.constants.X_OK)
        break
      }
    }
  }
  const order = [...restore].sort((a, b) => a.length - b.length)
  // Only directories replacing an original leaf own all their ignored descendants.
  const cleanup = new Set(), unlink = [], remove = []
  for (const p of [...order].reverse()) {
    for (let d = p; d !== '.'; d = dirname(d)) cleanup.add(d)
    const a = before.get(p), b = after.get(p)
    if ((!a || a.type === 'dir') && b && b.type !== 'dir') unlink.push(p)
  }
  for (const [p, b] of [...after].reverse()) {
    if (!cleanup.has(p) || b.type !== 'dir' || before.get(p)?.type === 'dir' || b.ignored) continue
    fs.accessSync(dirname(join(root, p)), fs.constants.W_OK | fs.constants.X_OK)
    remove.push(p)
  }
  for (const p of unlink) fs.unlinkSync(join(root, p))
  for (const p of remove) {
    if (subtrees.has(p)) {
      fs.rmSync(join(root, p), { recursive: true })
      continue
    }
    try { fs.rmdirSync(join(root, p)) } catch (e) { if (e.code !== 'ENOTEMPTY') throw e }
  }
  for (const p of order) {
    const a = before.get(p), path = join(root, p)
    if (!a) continue
    if (a.type === 'dir') {
      fs.mkdirSync(path, { recursive: true, mode: 0o700 })
      continue
    }
    // Replace each leaf atomically only after its original is ready.
    const temp = join(dirname(path), '.scope-' + randomUUID())
    try {
      if (a.type === 'link') fs.symlinkSync(a.target, temp)
      else {
        fs.copyFileSync(backup(p), temp)
        fs.chmodSync(temp, a.mode)
      }
      fs.renameSync(temp, path)
    } finally { fs.rmSync(temp, { force: true }) }
  }
  for (const p of order.reverse()) {
    const a = before.get(p)
    if (a?.type === 'dir') fs.chmodSync(join(root, p), a.mode)
  }
  if (violations.length) {
    const restored = inventory(state, before)
    for (const p of restore) check(same(before.get(p), restored.get(p)), 'restore failed: ' + p)
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [op, repo, arg] = process.argv.slice(2)
    check(op === 'snapshot' || op === 'verify', 'unknown scope operation')
    const result = op === 'snapshot' ? snapshot(repo, JSON.parse(arg)) : verify(repo, arg)
    console.log(JSON.stringify(result))
    if (result.violations?.length) process.exitCode = 1
  } catch (error) {
    console.log(JSON.stringify({ error: error.message, violations: error.violations }))
    process.exitCode = 2
  }
}
