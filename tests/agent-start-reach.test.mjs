// Which briefs need an owner's quote, compared with what the file system itself reaches: random trees of folders and
// links are built on disk, and every file a spelling can reach is found by walking them.
import assert from 'node:assert/strict'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, summary } from '../scripts/workflow-harness.mjs'
import { approvalCheck, fold, freezePatterns } from '../scripts/agent-start-policy.mjs'

const check = (links, { frozen = ['rules'], always = [], writable = [], tracked = [] } = {}) => {
  const map = new Map(Object.entries(links))
  const reason = approvalCheck({ frozen: freezePatterns(frozen), always, writable }, new Set([...tracked, ...map.keys()]), map)
  return spelling => reason(spelling) !== undefined
}

// Every real file below a path, following links, or 'open' when that leaves the root, loops or is the root itself.
function walk(root, path, files, seen, notes) {
  let real
  try { real = realpathSync.native(path) }
  catch (error) {
    if (error.code === 'ELOOP') notes.open = true
    else notes.dangling = true
    return
  }
  const name = relative(root, real)
  if (name === '' || name.startsWith('..')) { notes.open = true; notes.root ||= name === ''; return }
  if (seen.has(real)) return
  seen.add(real)
  if (!statSync(real).isDirectory()) { files.add(name); return }
  for (const entry of readdirSync(real)) walk(root, join(real, entry), files, seen, notes)
}
const reached = (root, spelling) => {
  const files = new Set(), notes = {}
  walk(root, root + '/' + spelling, files, new Set(), notes)
  return { files, ...notes }
}

// A small seeded generator, so a failure can be repeated.
const random = seed => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
await test('random links: exactly the spellings that reach a frozen file, the root or the outside need approval', () => {
  const folders = ['rules', 'rules/deep', 'src', 'src/deep', 'docs', 'docs/deep']
  const count = { asked: 0, passed: 0, open: 0 }
  for (let seed = 1; seed <= 250; seed++) {
    const next = random(seed), pick = list => list[Math.floor(next() * list.length)]
    const box = realpathSync(mkdtempSync(join(tmpdir(), 'agent-reach-'))), root = join(box, 'repo')
    try {
      const links = {}, tracked = []
      for (const folder of folders) {
        mkdirSync(join(root, folder), { recursive: true })
        writeFileSync(join(root, folder, 'f.md'), ''); tracked.push(folder + '/f.md')
      }
      const names = [...folders, ...folders.map(folder => folder + '/f.md')]
      const total = 1 + Math.floor(next() * 5)
      for (let i = 0; i < total; i++) {
        const home = pick(['', ...folders]), path = (home && home + '/') + 'l' + i
        const up = '../'.repeat(home ? home.split('/').length : 0)
        const target = pick([up + pick(names), up + pick(names), up + pick(names), up + pick(names) + '/..', up || '.', up + '..', '/etc', 'l' + i])
        symlinkSync(target, join(root, path)); links[path] = target; tracked.push(path); names.push(path)
      }
      const asks = check(links, { tracked }), frozen = reached(root, 'rules')
      for (const name of names) {
        for (const tail of ['', '/f.md', '/deep', '/..', '/../f.md', '/../..', '/../../src/f.md', '/../../rules/f.md', '/l0', '/l1/f.md']) {
          const spelling = name + tail, real = reached(root, spelling)
          if (real.dangling || frozen.dangling) continue
          const expected = Boolean(real.open || frozen.root || [...real.files].some(file => frozen.files.has(file)))
          if (asks(spelling) !== expected) assert.fail(`seed ${seed}: ${spelling} should ${expected ? '' : 'not '}ask; links ${JSON.stringify(links)}`)
          count[real.open ? 'open' : expected ? 'asked' : 'passed']++
        }
      }
    } finally { rmSync(box, { recursive: true, force: true }) }
  }
  for (const [kind, seen] of Object.entries(count)) assert.ok(seen > 300, kind + ' ' + seen)
})
await test('named cases: link to link, a folder holding a link, the root, the outside, and two ".." through a link', () => {
  const asks = check({ link: 'rules/deep', 'docs/link': '../rules', a: 'docs', b: 'a', 'd/r': '..', 'e/out': '/etc', 'g/up': '../../x', 'h/loop': 'loop', k: 'src' })
  for (const path of ['link/..', 'link/../../AGENTS.md/../rules/x', 'docs', 'a', 'b', 'a/link/x', 'b/link', 'd', 'd/r', 'd/r/src', 'e', 'g', 'h', '..', '../x', 'k/..', 'k/../..']) {
    if (path === 'd/r/src') assert.equal(asks(path), false, 'only src is reached')
    else assert.equal(asks(path), true, path)
  }
  for (const path of ['src', 'k', 'k/x', 'src/../k/x', 'docs/other.md', 'dd']) assert.equal(asks(path), false, path)
})
await test('a frozen link freezes what is behind it, and a writable path stays writable', () => {
  const asks = check({ 'rules/alias': '../src/real', 'src/real/more': '../../lib', 'rules/ok': 'w', 'rules/bad': 'w/x', chain: 'rules/alias' },
    { writable: ['rules/w', 'rules/ok'] })
  for (const path of ['src/real', 'src/real/x', 'src', 'lib/x', 'chain', 'rules/alias/x', 'rules/bad']) assert.equal(asks(path), true, path)
  for (const path of ['rules/w', 'rules/ok', 'rules/ok/x', 'other']) assert.equal(asks(path), false, path)
  const all = check({ 'rules/all': '..' })
  assert.equal(all('src/x'), true, 'a frozen link to the root freezes everything')
})
await test('a folder is not mixed up with one whose name starts the same, and some files are frozen even where writable', () => {
  assert.equal(check({ 'src2/l': '../rules' })('src'), false)
  const asks = check({ alias: 'Config.json' }, { always: ['config.json'], writable: ['config.json', 'alias', 'other'] })
  for (const path of ['config.json', 'alias', 'CONFIG.json']) assert.equal(asks(path), true, path)
  assert.equal(asks('other/x'), false)
})
await test('names that this file system opens as one file count as one name', () => {
  const box = mkdtempSync(join(tmpdir(), 'agent-fold-')), files = new Map()
  try {
    let shared = 0
    let opened = 0
    const names = ['ss', 'SS', 'fi', 'ffi', 'st', 'i\u0307', 'e\u0301', 'E\u0301', 'a\u0323\u0302', '\u1ea1\u0302', '\u1ead']
    for (let code = 0x21; code <= 0x1ffff; code++) {
      if (code === 0x2f || (code >= 0xac00 && code <= 0xdfff)) continue
      const char = String.fromCodePoint(code)
      if (new Set([char, char.toLowerCase(), char.toUpperCase(), char.normalize('NFD')]).size > 1) names.push(char)
    }
    for (const name of names) {
      const path = join(box, 'q' + name + 'q')
      let fd
      try { fd = openSync(path, 'a') } catch (error) {
        // Some filesystems reject Unicode spellings that Node can represent.
        if (error.code === 'EILSEQ') continue
        throw error
      }
      closeSync(fd)
      opened++
      const file = statSync(path, { bigint: true }).ino, first = files.get(file)
      if (first === undefined) { files.set(file, name); continue }
      shared++
      assert.equal(fold('q' + name + 'q'), fold('q' + first + 'q'), JSON.stringify([first, name]))
    }
    assert.ok(opened > 3000, `opened ${opened} of ${names.length} candidate names`)
    if (existsSync(join(box, 'QSSQ'))) assert.ok(shared > 1000 || process.platform !== 'darwin', String(shared))
  } finally { rmSync(box, { recursive: true, force: true }) }
  for (const other of ['agents', 'rule', 'rules2', 'r\u00fcles']) assert.notEqual(fold('rules'), fold(other))
})
await test('frozen names, patterns, links and writable paths are compared in that one form', () => {
  const nfc = 'r\u00e9gles', nfd = 're\u0301gles', upper = 'R\u00c9GLES'
  for (const committed of [nfc, nfd]) for (const named of [nfc, nfd, upper]) {
    assert.equal(check({}, { frozen: [committed] })(named + '/x'), true)
    assert.equal(check({}, { frozen: [committed + '/*.md'] })(named + '/x.md'), true)
    assert.equal(check({}, { frozen: ['docs/' + committed + '*/x'] })('docs/' + named + '1/x'), true)
    assert.equal(check({}, { frozen: ['r?gles/x'] })(named + '/x'), true)
    assert.equal(check({ [fold(committed)]: 'rules' })(named + '/x'), true)
    assert.equal(check({}, { frozen: ['docs'], writable: [fold('docs/' + committed)] })('docs/' + named + '/x'), false)
  }
  assert.equal(check({}, { frozen: ['strasse'] })('stra\u00dfe'), true)
  assert.equal(check({}, { always: ['AGENTS.md'] })('AGENT\u017f.md'), true)
  assert.equal(check({}, { frozen: ['r?gles/x'] })('reagles/x'), false)
})
await test('a path frozen by a pattern is still frozen under the name it was given', () => {
  const asks = check({ 'docs/l': '../src' }, { frozen: ['docs/*/x.md'] })
  assert.equal(asks('docs/l/x.md'), true)
  assert.equal(asks('src/y.md'), false)
})

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = summary().fail ? 1 : 0
