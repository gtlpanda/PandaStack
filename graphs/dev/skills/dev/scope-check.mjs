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

function decode(bytes) {
  const text = bytes.toString('utf8')
  check(Buffer.from(text).equals(bytes), 'non-UTF-8 path in scope inventory')
  return text
}

function git(cwd, args, input) {
  const r = spawnSync('git', args, { cwd, input, maxBuffer: 64 << 20 })
  check(r.status === 0 || (input && r.status === 1), 'scope Git query failed')
  return decode(r.stdout)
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
  const links = new Set(git(root, ['ls-files', '--stage', '-z']).split('\0')
    .filter(row => row.startsWith('160000 ')).map(row => row.slice(row.indexOf('\t') + 1)))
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
      const names = entries.get(d)?.ignored ? children.get(d) || [] : fs.readdirSync(join(root, d), { encoding: 'buffer' }).map(decode)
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
      const old = before?.get(p)
      const skip = !links.has(p) && !indexed.has(p) && !files.includes(p) &&
        (old?.type === type ? old.ignored :
        (!!entries.get(dirname(p))?.ignored || (name !== '.gitignore' && ignored.has(key))))
      const e = { type, mode: st.mode & 0o7777, ignored: skip }
      entries.set(p, e)
      // Only a newly created directory can opt its own contents out of inventory.
      if (before && !old && type === 'dir' && !skip) {
        const rule = join(path, '.gitignore')
        if (fs.lstatSync(rule, { throwIfNoEntry: false })?.isFile() &&
            /(?:^|\n)\*(?:\r?\n|$)/.test(fs.readFileSync(rule, 'utf8'))) {
          e.ignored = true
          continue
        }
      }
      if (type === 'dir' && (!skip || children.has(p))) {
        const marker = fs.lstatSync(join(path, '.git'), { throwIfNoEntry: false })
        if (links.has(p)) {
          check(!marker || marker.isFile() || marker.isDirectory(), 'unsafe gitlink: ' + p)
          e.type = 'gitlink'
          e.head = marker ? git(path, ['--git-dir=.git', '-c', 'core.hooksPath=/dev/null', 'rev-parse', '--verify', 'HEAD']).trim() : null
        } else if (marker) e.type = 'repository'
        else frontier.push(p)
      }
      if (skip) continue
      check(type && name !== '.git', 'unsupported scope entry: ' + p)
      if (!before) {
        if (type === 'file') bytes += st.size
        check(++count <= 50000 && bytes <= 256 * 1024 ** 2, '/dev snapshot exceeds 50,000 entries or 256 MiB. Ignore untracked build output in .gitignore or reduce the worktree.')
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
    check(typeof p === 'string' && !/[\\*?\x00-\x1f\x7f-\x9f]/.test(p) &&
      p.split('/').every(s => s && !['.', '..', '.git'].includes(s)), 'invalid scope path')
    let path = root
    for (const part of p.split('/')) {
      path = join(path, part)
      const st = fs.lstatSync(path, { throwIfNoEntry: false })
      check(!st || (path === join(root, p) ? st.isFile() && st.nlink === 1 : st.isDirectory()), 'unsafe scope: ' + p)
    }
  }
  // Publish only complete snapshots. A reused PID delays cleanup, never steals a lock.
  const parent = dirname(dir)
  if (fs.existsSync(dir)) {
    try {
      const saved = JSON.parse(fs.readFileSync(join(dir, 'snapshot.json')))
      const receipt = join(parent, 'last-result.json')
      if (saved.root === root && saved.dir === dir && typeof saved.token === 'string' && saved.token &&
          Array.isArray(saved.entries) && JSON.stringify(saved.files) === JSON.stringify(files) &&
          (!fs.existsSync(receipt) || JSON.parse(fs.readFileSync(receipt)).token !== saved.token)) return { token: saved.token }
    } catch { /* Unreadable state requires manual recovery. */ }
    throw Error('Scope active. Only after confirming abandonment, rename ' + dir + ' to ' + dir + '.abandoned-' + randomUUID())
  }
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
  const last = fs.existsSync(receipt) && JSON.parse(fs.readFileSync(receipt))
  if (!fs.existsSync(dir)) {
    check(last && last.token === token, 'unknown scope token')
    return last
  }
  const state = JSON.parse(fs.readFileSync(join(dir, 'snapshot.json')))
  check(state.root === root && state.dir === dir && token === state.token, 'wrong scope snapshot')

  // Commit the verdict before retiring the lock. A retry after publication
  // finishes retirement without sampling a different worktree.
  const result = last && last.token === token ? last : compare(state)
  if (result !== last) {
    fs.writeFileSync(receipt + '.tmp', JSON.stringify(result), { mode: 0o600 })
    fs.renameSync(receipt + '.tmp', receipt)
  }
  const retired = join(dirname(dir), 'scope-building-' + process.pid + '-' + randomUUID())
  fs.renameSync(dir, retired)
  fs.rmSync(retired, { recursive: true })
  return result
}

function compare(state) {
  const before = new Map(state.entries), after = inventory(state, before)
  const violations = [], ignored = []
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  for (const p of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(p), b = after.get(p)
    // A type transition is exempt only if both sides are ignored.
    if ((a?.ignored ?? true) && (b?.ignored ?? true)) {
      if (!(before.get(dirname(p)) ?? after.get(dirname(p)))?.ignored) ignored.push(p)
    } else if (state.files.includes(p)) {
      if (b && b.type !== 'file') violations.push(p)
    } else if (!same(a, b) && !((!a || !b) && (a ?? b).type === 'dir')) violations.push(p)
  }
  return { token: state.token, violations, ignored }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [op, repo, arg] = process.argv.slice(2)
    check(op === 'snapshot' || op === 'verify', 'unknown scope operation')
    const result = op === 'snapshot' ? snapshot(repo, JSON.parse(arg)) : verify(repo, arg)
    console.log(JSON.stringify(result))
    if (result.violations?.length) process.exitCode = 1
  } catch (error) {
    console.log(JSON.stringify({ error: error.message }))
    process.exitCode = 2
  }
}
