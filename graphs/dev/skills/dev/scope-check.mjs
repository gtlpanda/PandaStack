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

function inventory({ root, dir, tracked, files }, before) {
  const entries = new Map(), indexed = new Set(tracked), children = new Map()
  for (let p of [...tracked, ...files]) {
    while (p && p !== '.') {
      const d = dirname(p)
      if (!children.has(d)) children.set(d, new Set())
      children.get(d).add(basename(p))
      p = d
    }
  }
  const rules = join(dir, 'rules'), tree = before ? rules : root
  let count = 0, bytes = 0, frontier = ['.']
  while (frontier.length) {
    const batch = new Map()
    for (const d of frontier) {
      const names = entries.get(d)?.ignored ? children.get(d) || [] : fs.readdirSync(join(root, d))
      for (const name of names) {
        const p = join(d, name)
        if (p === '.git') continue
        const st = fs.lstatSync(join(root, p), { throwIfNoEntry: false })
        if (st) batch.set('./' + p + (st.isDirectory() ? '/' : ''), [p, st])
      }
    }
    frontier = []
    const ignored = new Set(batch.size ? git(tree, ['--git-dir=' + join(rules, '.git'),
      '--work-tree=' + tree, '-c', 'core.excludesFile=/dev/null', 'check-ignore', '--no-index', '-z', '--stdin'],
      [...batch.keys()].join('\0') + '\0').split('\0') : [])
    for (const [key, [p, st]] of batch) {
      const path = join(root, p), name = basename(p)
      const type = st.isDirectory() ? 'dir' : st.isFile() ? 'file' : st.isSymbolicLink() ? 'link' : null
      const skip = before?.get(p)?.ignored ?? (!indexed.has(p) && !files.includes(p) &&
        (!!entries.get(dirname(p))?.ignored || (name !== '.gitignore' && ignored.has(key))))
      const e = { type, mode: st.mode & 0o7777, ignored: skip }
      entries.set(p, e)
      if (type === 'dir' && (!skip || children.has(p))) frontier.push(p)
      if (skip) continue
      check(type && name !== '.git', 'unsupported scope entry: ' + p)
      if (!before) {
        if (type === 'file') bytes += st.size
        check(++count <= 50000 && bytes <= 256 * 1024 ** 2, 'scope snapshot exceeds limit')
        if (type === 'file') {
          const copy = join(dir, name === '.gitignore' ? 'rules' : 'copies', p)
          fs.mkdirSync(dirname(copy), { recursive: true })
          fs.copyFileSync(path, copy)
        }
      }
      if (type === 'link') e.target = fs.readlinkSync(path)
      if (type === 'file') e.hash = hash(path)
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
  check(!fs.existsSync(dir), 'Scope active. Only after confirming abandonment, rename ' + dir + ' to ' + dir + '.abandoned-' + randomUUID())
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
  const receipt = join(dirname(dir), 'last-result.json')
  if (!fs.existsSync(dir) && fs.existsSync(receipt)) {
    const last = JSON.parse(fs.readFileSync(receipt))
    check(last.token === token && last.violations.length, 'expired scope token')
    return last
  }
  const state = JSON.parse(fs.readFileSync(join(dir, 'snapshot.json')))
  check(state.root === root && state.dir === dir && token === state.token, 'wrong scope snapshot')
  const before = new Map(state.entries), after = inventory(state, before)
  const violations = [], ignored = []
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  for (const p of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(p), b = after.get(p)
    if ((a ?? b).ignored) {
      if (!(before.get(dirname(p)) ?? after.get(dirname(p)))?.ignored) ignored.push(p)
    } else if (state.files.includes(p)) {
      if (b && b.type !== 'file') violations.push(p)
    } else if (!same(a, b) && !((!a || !b) && (a ?? b).type === 'dir')) violations.push(p)
  }
  const log = join(dir, 'violations.json')
  const reported = [...new Set([...(fs.existsSync(log) ? JSON.parse(fs.readFileSync(log)) : []), ...violations])]
  try {
    fs.writeFileSync(log + '.tmp', JSON.stringify(reported))
    fs.renameSync(log + '.tmp', log)
    repair(state, before, after, violations, same)
    const result = { token, violations: reported, ignored }
    fs.writeFileSync(receipt + '.tmp', JSON.stringify(result))
    fs.renameSync(receipt + '.tmp', receipt)
    const retired = join(dirname(dir), 'scope-building-' + process.pid + '-' + randomUUID())
    fs.renameSync(dir, retired)
    fs.rmSync(retired, { recursive: true })
    return result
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
    if (b?.type === 'dir' && a?.type !== 'dir') subtrees.add(p)
    if (a?.type === 'dir' && b?.type === 'dir' && process.getuid() !== 0)
      check(fs.lstatSync(join(root, p)).uid === process.getuid(), 'cannot chmod: ' + p)
    let parent = dirname(p)
    for (let d = dirname(p); d !== '.'; d = dirname(d)) {
      if (!after.has(d)) restore.add(d)
      if (parent === d && after.get(d)?.type !== 'dir') parent = dirname(d)
      check(!after.has(d) || after.get(d).type === 'dir' || violations.includes(d), 'unsafe restore parent: ' + d)
    }
    if (a && a.type !== 'dir') check(fs.statSync(dir).dev === fs.statSync(join(root, parent)).dev, 'cross-device restore: ' + p)
    fs.accessSync(join(root, parent), fs.constants.W_OK | fs.constants.X_OK)
  }
  // Inventory is parent-first. Propagate ownership only through replacement trees.
  const owned = new Set(subtrees)
  for (const [p, entry] of after) {
    if (entry.type !== 'dir' || !(owned.has(p) || owned.has(dirname(p)))) continue
    owned.add(p)
    fs.accessSync(join(root, p), fs.constants.W_OK | fs.constants.X_OK)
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
    const path = join(root, p)
    if (subtrees.has(p)) fs.rmSync(path, { recursive: true })
    else try { fs.rmdirSync(path) } catch (e) { if (e.code !== 'ENOTEMPTY') throw e }
  }
  for (const p of order) {
    const a = before.get(p), path = join(root, p)
    if (!a) continue
    if (a.type === 'dir') {
      fs.mkdirSync(path, { recursive: true, mode: 0o700 })
      continue
    }
    // Replace each leaf atomically only after its original is ready.
    const temp = join(dir, 'restore-' + randomUUID())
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
