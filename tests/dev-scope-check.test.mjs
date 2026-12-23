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
await scenario('drift restores dirty tracked and nonignored files without changing the index', ({ write, path, git, start, end }) => {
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
  assert.equal(fs.readFileSync(path('shared.cache'), 'utf8'), 'dirty')
  assert.equal(fs.readFileSync(path('src/sibling.js'), 'utf8'), 'original')
  assert.equal(fs.existsSync(path('other')), false)
  assert.deepEqual(fs.readFileSync(path('notes')), Buffer.from([0, 255]))
  assert.equal(fs.statSync(path('notes')).mode & 0o777, 0o751)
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
  assert.equal(fs.existsSync(path('secret')), false)
  assert.equal(fs.existsSync(path('ui/hidden')), false)
  assert.equal(fs.readFileSync(path('ui/.gitignore'), 'utf8'), 'output\n')
})
await scenario('mode drift and replacement by a link are restored without following it', ({ path, start, end }) => {
  const mode = fs.statSync(path('shared.cache')).mode
  const token = start()
  fs.chmodSync(path('shared.cache'), 0o700)
  fs.unlinkSync(path('src/sibling.js'))
  fs.symlinkSync('../shared.cache', path('src/sibling.js'))
  assert.deepEqual(end(token, 1).violations.sort(), ['shared.cache', 'src/sibling.js'])
  assert.equal(fs.statSync(path('shared.cache')).mode, mode)
  assert.ok(fs.lstatSync(path('src/sibling.js')).isFile())
})
await scenario('invalid scope, overlap and stale verification fail closed', ({ start, end, path, run }) => {
  for (const files of [[], ['../x'], ['src'], ['.git/config'], ['src/*.js'], ['/root']]) start(files, 2)
  const token = start()
  const lock = path('.git/harness-dev/scope-active')
  assert.ok(run('snapshot', '["x"]', 2).error.includes('rename ' + lock + ' to ' + lock + '.abandoned-'))
  end('wrong', 2)
  end(token)
  end(token, 2)
})
await scenario('snapshot bounds exclude ignored copies and leave no partial lock', ({ start, end, write, path }) => {
  write('large', '')
  fs.truncateSync(path('large'), 256 * 1024 ** 2 + 1)
  start(undefined, 2)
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
await scenario('a tracked file survives removal of its ignored parent', ({ start, end, git, path, write }) => {
  write('logs/tracked', 'original')
  git('add', '-f', 'logs/tracked')
  const token = start()
  fs.rmSync(path('logs'), { recursive: true })
  assert.deepEqual(end(token, 1).violations, ['logs/tracked'])
  assert.equal(fs.readFileSync(path('logs/tracked'), 'utf8'), 'original')
})
await scenario('F1 ignores machine-specific excludes when enforcing scope', ({ git, path, write, start, end }) => {
  git('config', 'core.excludesFile', path('.git/global'))
  const token = start()
  write('.git/global', 'global-only\n')
  write('.git/info/exclude', 'local-only\n')
  for (const p of ['global-only', 'local-only']) write(p, 'drift')
  assert.deepEqual(end(token, 1).violations.sort(), ['global-only', 'local-only'])
})
await scenario('F2 a blocked restore preserves siblings and permits retry', ({ git, path, write, start, end }) => {
  write('logs/tracked', 'original')
  git('add', '-f', 'logs/tracked')
  const token = start()
  fs.rmSync(path('logs'), { recursive: true })
  write('logs', 'blocker')
  write('src/sibling.js', 'drift')
  assert.match(end(token, 2).error, /unsafe restore parent/)
  assert.equal(fs.readFileSync(path('src/sibling.js'), 'utf8'), 'drift')
  fs.unlinkSync(path('logs'))
  end(token, 1)
  assert.equal(fs.readFileSync(path('src/sibling.js'), 'utf8'), 'original')
})
await scenario('F3 git rm may remove the last scoped file and its directory', ({ git, path, write, start, end }) => {
  write('docs/old.md', 'old')
  git('add', 'docs/old.md')
  const token = start(['docs/old.md'])
  git('rm', '-q', '-f', 'docs/old.md')
  assert.deepEqual(end(token).violations, [])
  assert.ok(!fs.existsSync(path('docs')))
})
await scenario('F2 replace an entire violating subtree including ignored children', ({ path, write, start, end }) => {
  write('docs/removed.md', 'kept')
  const token = start()
  write('shared.cache', 'drift')
  fs.unlinkSync(path('docs/removed.md'))
  fs.unlinkSync(path('src/sibling.js'))
  write('src/sibling.js/x.cache', 'artifact')
  fs.mkdirSync(path('src/sibling.js/empty'))
  write('src/sibling.js/deep/child', 'drift')
  assert.deepEqual(end(token, 1).violations.sort(), ['docs/removed.md', 'shared.cache', 'src/sibling.js', 'src/sibling.js/deep/child'])
  for (const [p, value] of [['src/sibling.js', 'original'], ['shared.cache', 'index'], ['docs/removed.md', 'kept']])
    assert.equal(fs.readFileSync(path(p), 'utf8'), value)
  end(start())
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
      assert.deepEqual(end(arg, 1).violations.sort(), ['other/f', 'src', 'src/sibling.js'])
      assert.equal(fs.statSync(path('src')).mode, mode)
      assert.equal(fs.readFileSync(path('src/sibling.js'), 'utf8'), 'original')
      assert.equal(fs.readFileSync(path('src/mine.js'), 'utf8'), 'keep')
      assert.ok(!fs.existsSync(path('other/f')))
    }
    assert.ok(!fs.existsSync(lock))
  }
})
await scenario('F2 preflight covers rmdir and retains violations across retries', ({ path, write, start, end }) => {
  fs.mkdirSync(path('d'), { mode: 0o555 })
  const token = start()
  fs.chmodSync(path('d'), 0o755)
  write('d/n/f', 'drift')
  fs.chmodSync(path('d'), 0o555)
  try {
    if (process.getuid() !== 0) {
      for (let i = 0; i < 2; i++) assert.deepEqual(end(token, 2).violations, ['d/n/f'])
      assert.equal(fs.readFileSync(path('d/n/f'), 'utf8'), 'drift')
      fs.chmodSync(path('d'), 0o755)
      fs.rmSync(path('d/n'), { recursive: true })
      fs.chmodSync(path('d'), 0o555)
    }
    assert.deepEqual(end(token, 1).violations, ['d/n/f'])
  } finally { fs.chmodSync(path('d'), 0o755) }
})

for (const mode of [0o711, 0o555]) await scenario('F4/F6 restore children before mode ' + mode.toString(8), ({ path, write, start, end }) => {
  write('ro/f', 'keep')
  fs.chmodSync(path('ro'), mode)
  const token = start()
  fs.chmodSync(path('ro'), 0o755)
  fs.rmSync(path('ro'), { recursive: true })
  try {
    assert.deepEqual(end(token, 1).violations, ['ro/f'])
    assert.equal(fs.readFileSync(path('ro/f'), 'utf8'), 'keep')
    assert.equal(fs.statSync(path('ro')).mode & 0o777, mode)
  } finally { if (fs.existsSync(path('ro'))) fs.chmodSync(path('ro'), 0o755) }
})
await scenario('F7 literal colon names at snapshot and verify', ({ path, write, start, end }) => {
  write(':!notes', 'old')
  const token = start([':!notes'])
  write(':!notes', 'mine')
  write(':(icase)tmp', 'drift')
  assert.deepEqual(end(token, 1).violations, [':(icase)tmp'])
  assert.ok(!fs.existsSync(path(':(icase)tmp')))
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
    assert.equal(fs.readFileSync(path('logs/tracked'), 'utf8'), 'old')
  } finally { fs.chmodSync(path('node_modules'), 0o755) }
})
await scenario('F9 scoped directory fails even if new', ({ path, write, start, end }) => {
  for (const empty of [true, false]) {
    const token = start()
    fs.mkdirSync(path('src/mine.js'))
    if (!empty) write('src/mine.js/x.cache', 'artifact')
    assert.deepEqual(end(token, 1).violations, ['src/mine.js'])
    assert.ok(!fs.existsSync(path('src/mine.js')))
  }
})
