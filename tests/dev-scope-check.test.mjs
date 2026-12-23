import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { REPO, test } from '../scripts/workflow-harness.mjs'

const cli = join(REPO, 'graphs/dev/skills/dev/scope-check.mjs')
async function scenario(name, check) {
  await test(name, () => {
    const repo = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'dev-scope-')))
    const path = name => join(repo, name)
    const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' })
    const write = (name, bytes) => {
      fs.mkdirSync(dirname(path(name)), { recursive: true })
      fs.writeFileSync(path(name), bytes)
    }
    const run = (op, arg, expected = 0) => {
      const r = spawnSync(process.execPath, [cli, op, repo, arg], { encoding: 'utf8' })
      assert.equal(r.status, expected, r.stderr || r.stdout)
      return JSON.parse(r.stdout)
    }
    const start = (files = ['src/mine.js'], code) => run('snapshot', JSON.stringify(files), code).token
    const end = (token, code) => run('verify', token, code)
    try {
      git('init', '-q')
      write('.gitignore', '/logs/\nnode_modules/\n*.cache\n')
      write('shared.cache', 'index')
      write('src/sibling.js', 'original')
      git('add', '-f', '.gitignore', 'shared.cache', 'src/sibling.js')
      check({ run, path, write, git, start, end })
    } finally { fs.rmSync(repo, { recursive: true, force: true }) }
  })
}

await scenario('allowed edits and ignored artifacts pass and are reported', ({ write, path, start, end }) => {
  const artifacts = ['logs/old', 'logs/x', 'ui/node_modules/pkg/index.js']
  write('logs/old', 'a')
  const token = start()
  write('src/mine.js', 'mine')
  for (const file of artifacts) write(file, 'b')
  write('logs/.gitignore', '*\n')
  const result = end(token)
  assert.equal(fs.readFileSync(path('logs/.gitignore'), 'utf8'), '*\n')
  assert.deepEqual(result.ignored.sort(), ['logs', 'ui/node_modules'])
  assert.deepEqual(result.violations, [])
  for (const file of artifacts) assert.equal(fs.readFileSync(path(file), 'utf8'), 'b')
  assert.equal(fs.readFileSync(path('src/mine.js'), 'utf8'), 'mine')
})

await scenario('rename, deletion and dirty tracked edits leave the index and worktree untouched', ({ write, path, git, start, end }) => {
  write('shared.cache', 'dirty')
  write('notes', Buffer.from([0, 255]))
  fs.chmodSync(path('notes'), 0o751)
  const token = start()
  write('shared.cache', 'drift')
  fs.renameSync(path('src/sibling.js'), path('other'))
  fs.unlinkSync(path('notes'))
  write('src/mine.js', 'keep')
  assert.deepEqual(end(token, 1).violations.sort(), ['notes', 'other', 'shared.cache', 'src/sibling.js'])
  assert.equal(git('show', ':shared.cache'), 'index')
  assert.equal(fs.readFileSync(path('shared.cache'), 'utf8'), 'drift')
  assert.equal(fs.readFileSync(path('other'), 'utf8'), 'original')
  for (const p of ['notes', 'src/sibling.js']) assert.ok(!fs.existsSync(path(p)))
  assert.equal(fs.readFileSync(path('src/mine.js'), 'utf8'), 'keep')
})

await scenario('pre-leaf ignore rules prevent hiding new paths or exposing ignored ones', ({ write, path, start, end }) => {
  write('ui/.gitignore', 'output\n')
  const token = start()
  write('.gitignore', 'secret\n')
  write('ui/.gitignore', 'hidden\n')
  for (const file of ['secret', 'ui/hidden', 'ui/output', 'logs/x']) write(file, 'x')
  const report = end(token, 1)
  assert.deepEqual(report.violations.sort(), ['.gitignore', 'secret', 'ui/.gitignore', 'ui/hidden'])
  assert.deepEqual(report.ignored.sort(), ['logs', 'ui/output'])
  assert.equal(fs.existsSync(path('secret')), true)
  assert.equal(fs.existsSync(path('ui/hidden')), true)
  assert.equal(fs.readFileSync(path('ui/.gitignore'), 'utf8'), 'hidden\n')
})

await scenario('mode drift and replacement by a link are reported without following it', ({ path, start, end }) => {
  const token = start()
  fs.chmodSync(path('shared.cache'), 0o700)
  fs.unlinkSync(path('src/sibling.js'))
  fs.symlinkSync('../shared.cache', path('src/sibling.js'))
  assert.deepEqual(end(token, 1).violations.sort(), ['shared.cache', 'src/sibling.js'])
  assert.equal(fs.statSync(path('shared.cache')).mode & 0o777, 0o700)
  assert.equal(fs.readlinkSync(path('src/sibling.js')), '../shared.cache')
})

await scenario('invalid scope, overlap and stale verification fail closed', ({ start, end, path, run }) => {
  for (const files of [[], ['../x'], ['src'], ['.git/config'], ['src/*.js'], ['/root'], ['a\\b'], ['a\nb'], ['a\x7fb']]) start(files, 2)
  const token = start()
  const lock = path('.git/harness-dev/scope-active')
  assert.ok(run('snapshot', '["x"]', 2).error.includes('rename ' + lock + ' to ' + lock + '.abandoned-'))
  end('wrong', 2)
  const clean = end(token)
  assert.deepEqual(end(token), clean)
  end('unknown', 2)
  const next = start()
  end(token, 2)
  end(next)
  end(token, 2)
})

await scenario('snapshot bounds exclude ignored copies and leave no partial lock', ({ start, end, write, path, run }) => {
  write('large', '')
  fs.truncateSync(path('large'), 256 * 1024 ** 2 + 1)
  assert.match(run('snapshot', '["src/mine.js"]', 2).error, /50,000 entries or 256 MiB.*ignore/i)
  fs.unlinkSync(path('large'))
  write('logs/private', 'ignored')
  const token = start()
  assert.ok(!fs.existsSync(path('.git/harness-dev/scope-active/copies/logs/private')))
  fs.unlinkSync(path('logs/private'))
  fs.mkdirSync(path('empty'))
  assert.deepEqual(end(token).ignored, ['logs'])
  assert.ok(!fs.existsSync(path('logs/private')))
  assert.ok(fs.existsSync(path('empty')))
})

await scenario('deleting an ignored parent reports its tracked file', ({ start, end, git, path, write }) => {
  write('logs/tracked', 'original')
  git('add', '-f', 'logs/tracked')
  const token = start()
  fs.rmSync(path('logs'), { recursive: true })
  assert.deepEqual(end(token, 1).violations, ['logs/tracked'])
  assert.ok(!fs.existsSync(path('logs')))
})

await scenario('F1 ignores machine-specific excludes when enforcing scope', ({ git, path, write, start, end }) => {
  git('config', 'core.excludesFile', path('.git/global'))
  const token = start()
  write('.git/global', 'global-only\n')
  write('.git/info/exclude', 'local-only\n')
  for (const p of ['global-only', 'local-only']) write(p, 'drift')
  assert.deepEqual(end(token, 1).violations.sort(), ['global-only', 'local-only'])
})

await scenario('F3 git rm may remove the last scoped file and its directory', ({ git, path, write, start, end }) => {
  write('docs/old.md', 'old')
  git('add', 'docs/old.md')
  const token = start(['docs/old.md'])
  git('rm', '-q', '-f', 'docs/old.md')
  assert.deepEqual(end(token).violations, [])
  assert.ok(!fs.existsSync(path('docs')))
})

await scenario('type change and added child are reported without removing ignored children', ({ path, write, start, end }) => {
  write('docs/removed.md', 'kept')
  const token = start()
  write('shared.cache', 'drift')
  fs.unlinkSync(path('docs/removed.md'))
  fs.unlinkSync(path('src/sibling.js'))
  write('src/sibling.js/x.cache', 'artifact')
  write('src/sibling.js/deep/child', 'drift')
  assert.deepEqual(end(token, 1).violations.sort(), ['docs/removed.md', 'shared.cache', 'src/sibling.js', 'src/sibling.js/deep/child'])
  assert.equal(fs.readFileSync(path('src/sibling.js/x.cache'), 'utf8'), 'artifact')
})

await scenario('F5/F8 interrupt every snapshot and verify mutation', ({ path, start, end, write }) => {
  const lock = path('.git/harness-dev/scope-active')
  for (const op of ['snapshot', 'verify']) for (let i = 1; ; i++) {
    const hook = `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module'
      let n=${i}
      for (const key of 'mkdirSync copyFileSync writeFileSync renameSync unlinkSync rmdirSync chmodSync rmSync'.split(' ')) {
        const fn=fs[key]
        fs[key]=(...args)=>{
          if (key==='rmSync' && args[1]?.recursive && args[0].includes('scope-building-')) fs.unlinkSync(args[0]+'/snapshot.json')
          const r=fn(...args); if (!--n) process.kill(process.pid,'SIGKILL'); return r
        }
      }
      syncBuiltinESMExports()`
    const mode = fs.statSync(path('src')).mode
    const arg = op === 'snapshot' ? '["src/mine.js"]' : start()
    if (op === 'verify') {
      write('src/mine.js', 'keep')
      fs.chmodSync(path('src'), mode ^ 0o010)
      write('other/f', 'drift')
      write('src/sibling.js', 'drift')
    }
    const r = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(hook), cli, op, path('.'), arg])
    if (!r.signal) {
      assert.equal(r.status, Number(op === 'verify'), String(r.stdout))
      if (op === 'snapshot') end(JSON.parse(r.stdout).token)
      console.log(op, i - 1, 'interruptions')
      break
    }
    assert.equal(r.signal, 'SIGKILL')
    if (op === 'snapshot') {
      if (fs.existsSync(lock)) end(JSON.parse(fs.readFileSync(join(lock, 'snapshot.json'))).token)
      else end(start())
    } else {
      const receipt = path('.git/harness-dev/last-result.json')
      if (fs.existsSync(receipt) && JSON.parse(fs.readFileSync(receipt)).token === arg) {
        if (fs.existsSync(lock)) start(undefined, 2)
        write('later', 'after publication')
      }
      assert.deepEqual(end(arg, 1).violations.sort(), ['other/f', 'src', 'src/sibling.js'])
      fs.rmSync(path('later'), { force: true })
      assert.equal(fs.statSync(path('src')).mode, mode ^ 0o010)
      assert.equal(fs.readFileSync(path('src/sibling.js'), 'utf8'), 'drift')
      assert.equal(fs.readFileSync(path('src/mine.js'), 'utf8'), 'keep')
      assert.equal(fs.readFileSync(path('other/f'), 'utf8'), 'drift')
      fs.rmSync(path('other'), { recursive: true })
      fs.chmodSync(path('src'), mode)
      write('src/sibling.js', 'original')
      assert.deepEqual(end(arg, 1).violations.sort(), ['other/f', 'src', 'src/sibling.js'])
    }
    assert.ok(!fs.existsSync(lock))
  }
})

await scenario('F7 literal colon names at snapshot and verify', ({ path, write, start, end }) => {
  write(':!notes', 'old')
  const token = start([':!notes'])
  write(':!notes', 'mine')
  write(':(icase)tmp', 'drift')
  assert.deepEqual(end(token, 1).violations, [':(icase)tmp'])
  assert.ok(fs.existsSync(path(':(icase)tmp')))
  assert.equal(fs.readFileSync(path(':!notes'), 'utf8'), 'mine')
})

await scenario('opaque ignored siblings preserve tracked coverage', ({ git, path, write, start, end }) => {
  write('logs/tracked', 'old')
  git('add', '-f', 'logs/tracked')
  execFileSync('mkfifo', [path('logs/fifo')])
  fs.mkdirSync(path('node_modules'), { mode: 0 })
  try {
    const token = start()
    write('logs/tracked', 'new')
    assert.deepEqual(end(token, 1).violations, ['logs/tracked'])
    assert.equal(fs.readFileSync(path('logs/tracked'), 'utf8'), 'new')
  } finally { fs.chmodSync(path('node_modules'), 0o755) }
})

await scenario('F9 scoped directory fails even if new', ({ path, write, start, end }) => {
  for (const empty of [true, false]) {
    const token = start()
    fs.mkdirSync(path('src/mine.js'))
    if (!empty) write('src/mine.js/x.cache', 'artifact')
    assert.deepEqual(end(token, 1).violations, ['src/mine.js'])
    assert.ok(fs.statSync(path('src/mine.js')).isDirectory())
    fs.rmSync(path('src/mine.js'), { recursive: true })
  }
})

await scenario('F11 route names are literal scope paths', ({ write, start, end }) => {
  const paths = ['app/[id]/page.tsx', 'app/{one,two}/page.tsx']
  const token = start(paths)
  for (const p of [...paths, 'app/i/page.tsx', 'app/one/page.tsx']) write(p, 'edit')
  assert.deepEqual(end(token, 1).violations.sort(), ['app/i/page.tsx', 'app/one/page.tsx'])
})

await scenario('verify reports an out-of-scope edit and leaves it in place', ({ write, path, start, end }) => {
  const token = start()
  write('src/sibling.js', 'edited')
  const result = end(token, 1)
  assert.deepEqual(result.violations, ['src/sibling.js'])
  assert.equal(fs.readFileSync(path('src/sibling.js'), 'utf8'), 'edited')
  write('src/sibling.js', 'original')
  assert.deepEqual(end(token, 1), result)
})

await scenario('link retarget and read-only parent drift are reported in place', ({ path, write, start, end }) => {
  fs.symlinkSync('old', path('alias'))
  fs.mkdirSync(path('d'), { mode: 0o700 })
  const token = start()
  fs.unlinkSync(path('alias'))
  fs.symlinkSync('new', path('alias'))
  write('d/new', 'keep')
  fs.chmodSync(path('d'), 0o555)
  try {
    assert.deepEqual(end(token, 1).violations.sort(), ['alias', 'd', 'd/new'])
    assert.equal(fs.readlinkSync(path('alias')), 'new')
    assert.equal(fs.readFileSync(path('d/new'), 'utf8'), 'keep')
    assert.equal(fs.statSync(path('d')).mode & 0o777, 0o555)
  } finally { fs.chmodSync(path('d'), 0o700) }
})

for (const p of ['ui/node_modules', 'logs']) await scenario('F1 ignored directory replaced at ' + p, ({ path, write, start, end }) => {
  write(p + '/old', 'ignored')
  const token = start()
  fs.rmSync(path(p), { recursive: true })
  if (p === 'logs') write(p, 'file')
  else fs.symlinkSync('../node_modules', path(p))
  const result = end(token, 1)
  assert.deepEqual(result.violations, [p])
  assert.deepEqual(result.ignored, [])
  assert.equal(p === 'logs' ? fs.readFileSync(path(p), 'utf8') : fs.readlinkSync(path(p)), p === 'logs' ? 'file' : '../node_modules')
})

await scenario('F7 reject non-UTF-8 names before looking up a lossy path', ({ path, start, end }) => {
  const token = start()
  const bad = Buffer.concat([Buffer.from(path('f')), Buffer.from([255])])
  let preload = []
  try { fs.writeFileSync(bad, 'outside') } catch (error) {
    if (!['EINVAL', 'EILSEQ'].includes(error.code)) throw error
    // Filesystems such as APFS reject invalid bytes. Inject the same directory entry.
    const hook = `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module'
      const read = fs.readdirSync, bad = Buffer.from([102,255])
      fs.readdirSync = (p,o) => read(p,o).concat(p === process.argv[3] ? [o?.encoding === 'buffer' ? bad : bad.toString()] : [])
      syncBuiltinESMExports()`
    preload = ['--import', 'data:text/javascript,' + encodeURIComponent(hook)]
  }
  console.log('F7 filename source:', preload.length ? 'injected directory entry' : 'filesystem')
  const r = spawnSync(process.execPath, [...preload, cli, 'verify', path('.'), token], { encoding: 'utf8' })
  assert.equal(r.status, 2, r.stdout)
  assert.match(JSON.parse(r.stdout).error, /non-UTF-8/)
  if (!preload.length) fs.unlinkSync(bad)
  end(token)
})

for (const move of [false, true]) await scenario('gitlink is opaque, HEAD moved = ' + move, ({ git, write, start, end, path }) => {
  git('init', '-q', '--separate-git-dir=' + path('.git/lib'), 'vendor/lib')
  const commit = () => git('-C', 'vendor/lib', '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=t',
    '-c', 'user.email=t@example.org', 'commit', '--no-gpg-sign', '--allow-empty', '-qm', 'test')
  commit()
  git('update-index', '--add', '--cacheinfo', '160000', git('-C', 'vendor/lib', 'rev-parse', 'HEAD').trim(), 'vendor/lib')
  const token = start()
  write('vendor/lib/untracked', 'opaque')
  if (move) commit()
  assert.deepEqual(end(token, Number(move)).violations, move ? ['vendor/lib'] : [])
})

await scenario('nested checkout presence matters, its internals do not', ({ git, path, write, start, end }) => {
  git('init', '-q', 'nested')
  const token = start()
  write('nested/inside', 'opaque')
  assert.deepEqual(end(token).violations, [])
  const next = start()
  fs.rmSync(path('nested'), { recursive: true })
  git('init', '-q', 'added')
  assert.deepEqual(end(next, 1).violations.sort(), ['added', 'nested'])
})
await scenario('snapshot retries reuse only an identical unverified scope', ({ start, end, write }) => {
  const files = ['a', 'b'], token = start(files)
  write('outside', 'keep original baseline')
  start(['b', 'a'], 2)
  assert.equal(start(files), token)
  assert.deepEqual(end(token, 1).violations, ['outside'])
  const next = start(files)
  assert.notEqual(next, token)
  end(next)
})
await scenario('new pytest cache can self-ignore as one boundary', ({ start, write, end }) => {
  const token = start()
  write('.pytest_cache/.gitignore', '# pytest\n*\n')
  write('.pytest_cache/v/cache/nodeids', '[]')
  const result = end(token)
  assert.deepEqual(result.ignored, ['.pytest_cache'])
  assert.deepEqual(result.violations, [])
})
for (const [dir, rule] of [['src', '*'], ['new', '*.js']]) await scenario('no self-ignore for ' + dir + '/' + rule, ({ start, write, end }) => {
  const token = start()
  write(dir + '/.gitignore', rule + '\n')
  write(dir + '/outside.js', 'drift')
  assert.deepEqual(end(token, 1).violations.sort(), [dir + '/.gitignore', dir + '/outside.js'])
})
