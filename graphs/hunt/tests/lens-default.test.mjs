// lens-default.test.mjs - the owner's own lens assignments for every repository on a machine:
// ~/.config/pandastack/hunt.json, read by a Codex discover hunt when the repository sets no bughuntLensProviders.
import assert from 'node:assert/strict'
import fs, { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { test } from '../../../scripts/workflow-harness.mjs'
import { safeGit } from '../skills/bughunt/git-env.mjs'
import { chooseAssignments, OWNER_FILE } from '../skills/bughunt/lens-providers.mjs'
import { publishNativeRefusal } from '../skills/bughunt/native-status.mjs'
import { resolveIncident } from './owner-terminal.mjs'

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'bughunt', 'native-cli.mjs')
const SECURITY = '{"lensProviders":{"security":"claude"}}'
const OFF = { elsewhere: {}, note: null }
const temp = (name, parent = tmpdir()) => mkdtempSync(join(realpathSync(parent), name))
function isOutsideGit(directory) {
  const discovery = safeGit(directory, ['rev-parse', '--show-toplevel'])
  return discovery.status === 128 && /not a git repository/.test(discovery.error ?? '')
}
function nonCheckoutHome(candidates = [tmpdir(), '/tmp', '/var/tmp']) {
  for (const candidate of candidates) {
    try {
      const parent = realpathSync(candidate)
      if (isOutsideGit(parent)) return temp('lens-default-', parent)
    } catch (error) {
      if (!['EACCES', 'EPERM', 'ENOENT', 'ENOTDIR', 'EROFS'].includes(error.code)) throw error
    }
  }
  throw new Error('The non-checkout fixture needs a writable temporary directory outside Git')
}
const withHome = async (text, fn, allocate = () => temp('lens-default-')) => {
  const home = allocate(), file = join(home, OWNER_FILE)
  mkdirSync(dirname(file), { recursive: true })
  if (text !== null) writeFileSync(file, text)
  try { await fn({ home, file, choose: (own, mode = 'discover', provider = 'codex') => chooseAssignments(own, { env: { HOME: home }, provider, mode }) }) }
  finally { rmSync(home, { recursive: true, force: true }) }
}

console.log("== lens default: the owner's machine file")
await test('with no owner file a hunt runs every lens as before', () => withHome(null, ({ choose }) => assert.deepEqual(choose(undefined), OFF)))
await test('a HOME that is missing, empty or relative names no owner file', () => withHome(SECURITY, ({ home }) => {
  for (const env of [{}, { HOME: '' }, { HOME: relative(process.cwd(), home) }]) assert.deepEqual(chooseAssignments(undefined, { env, provider: 'codex', mode: 'discover' }), OFF)
}))
await test('the owner file assigns the lens when the repository is silent, and the note says where that came from', () => withHome(` ${SECURITY.replace(':', ' :\n ')}\n`, ({ file, choose }) => {
  const { elsewhere, note } = choose(undefined)
  assert.deepEqual(elsewhere, { security: 'claude' })
  assert.ok(note.startsWith(`security is left to claude when the change needs it, set in ${file}`), note)
  assert.deepEqual(choose(undefined, 'discover', 'claude'), OFF, 'a lens assigned to the provider that hunts stays with it')
}))
await test("the repository's own setting wins, an empty one included, and the owner file is not read", () => withHome('not json', ({ choose }) => {
  assert.deepEqual(choose({}), OFF)
  assert.deepEqual(choose(null), OFF)
  assert.deepEqual(choose({ errors: 'claude' }), { elsewhere: { errors: 'claude' }, note: null })
}))
await test('repair hunts are unchanged: they run every lens and do not read the owner file', () => withHome('not json', ({ choose }) => {
  for (const mode of ['propose', 'fix']) assert.deepEqual(choose(undefined, mode), OFF)
}))
await test('a malformed owner file is refused by name, never ignored', async () => {
  for (const text of ['', 'not json', 'null', '[]', '"x"', '{}', '{"lensProviders":null}', '{"lensProviders":[]}', '{"lensProviders":"claude"}',
    '{"lensProviders":{"security":"gemini"}}', '{"lensProviders":{"secrets":"claude"}}', '{"lensProviders":{"secu rity":"claude"}}',
    '{"lensProviders":{"__proto__":"claude"}}', '{"lensProviders":{"security":"claude"},"more":1}',
    '{"lensProviders":{"security":"claude","security":"codex"}}', '{"lensProviders":{"security":"codex","\\u0073ecurity":"claude"}}', '{"lensProviders":{"security":"claude","security":"claude"}}', '{"lensProviders":{},"lensProviders":{"security":"claude"}}',
    SECURITY + ' '.repeat(5000)]) {
    await withHome(text, ({ file, choose }) => assert.throws(() => choose(undefined), e => e.message.includes(file) && !e.message.includes('bughuntLensProviders'), text.slice(0, 80)))
  }
})
await test('an owner file that cannot be read is refused: a folder, a named pipe, a link to nothing', () => withHome(null, ({ file, choose }) => {
  const refused = what => { assert.throws(() => choose(undefined), e => e.message.includes(file), what); rmSync(file, { recursive: true }) }
  mkdirSync(file); refused('folder')
  assert.equal(spawnSync('mkfifo', [file]).status, 0); refused('pipe')
  symlinkSync(join(dirname(file), 'gone.json'), file); refused('dangling link')
}))

await test('the file is judged by what it says, not by how its JSON is spelled', () => withHome('{"lensPro\\u0076iders":\t{"\\u0073ecurity":"cl\\u0061ude"}}\r\n', ({ choose }) => {
  assert.deepEqual(choose(undefined).elsewhere, { security: 'claude' })
}))
await test('a path where the file cannot exist means no owner file', () => withHome(null, ({ file, choose }) => {
  rmSync(dirname(file), { recursive: true }); writeFileSync(dirname(file), 'a file, not a folder')
  assert.deepEqual(choose(undefined), OFF)
}))
await test('the file is opened once: one that replaces it after the checks is never read', () => withHome(SECURITY, ({ file, choose }) => {
  const real = { statSync: fs.statSync, fstatSync: fs.fstatSync }
  let replaced = false
  for (const name of Object.keys(real)) fs[name] = (...args) => {
    const found = real[name](...args)
    if (!replaced && found?.isFile() && found.size === SECURITY.length) {
      replaced = true
      writeFileSync(`${file}.new`, '{"lensProviders":{"errors":"claude"}}' + ' '.repeat(5000)); renameSync(`${file}.new`, file)
    }
    return found
  }
  syncBuiltinESMExports()
  try { assert.deepEqual(choose(undefined).elsewhere, { security: 'claude' }) }
  finally { Object.assign(fs, real); syncBuiltinESMExports() }
  assert.equal(replaced, true, 'the replacement never happened')
}))

console.log('== lens default: the Codex CLI')
const cli = async (ownerText, autobuild, fn) => withHome(ownerText, ({ home, file }) => {
  const repo = temp('owner-cli-') // the name owner-terminal.mjs accepts
  const git = (...argv) => assert.equal(spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@localhost', '-c', 'core.hooksPath=/dev/null', ...argv]).status, 0)
  try {
    git('init', '-q', '-b', 'main'); git('commit', '-q', '--allow-empty', '-m', 'base'); git('switch', '-qc', 'feat')
    writeFileSync(join(repo, 'a.mjs'), 'export const a = 1\n'); git('add', 'a.mjs'); git('commit', '-qm', 'feat')
    if (autobuild) writeFileSync(join(repo, 'autobuild.json'), JSON.stringify(autobuild))
    const run = (from = null) => spawnSync(process.execPath, [CLI, ...(from ? [] : ['--repo', repo]), '--base', 'main', '--codex-bin', '/nonexistent'], { cwd: from ?? undefined, encoding: 'utf8', env: { ...process.env, HOME: home } })
    return fn({ run, file, repo, intakeRan: () => existsSync(join(repo, '.git', 'bughunt')) })
  } finally { rmSync(repo, { recursive: true, force: true }) }
})
await test('native-cli prints the source of the assignment before the hunt', () => cli(SECURITY, null, ({ run, file }) => {
  const r = run()
  assert.ok(r.stdout.startsWith(`note: security is left to claude when the change needs it, set in ${file}`), r.stdout + r.stderr)
}))
await test('native-cli stops with exit 12 before intake on a malformed owner file', () => cli('{}', null, ({ run, file, intakeRan }) => {
  const r = run()
  assert.equal(r.status, 12, r.stdout + r.stderr)
  assert.ok(r.stderr.includes(file), r.stderr)
  assert.equal(intakeRan(), false)
}))
await test("a project's env.vars cannot point the hunt at another owner file", async () => {
  const other = temp('lens-default-other-')
  try {
    mkdirSync(dirname(join(other, OWNER_FILE)), { recursive: true }); writeFileSync(join(other, OWNER_FILE), SECURITY)
    await cli(null, { env: { vars: { HOME: other } } }, ({ run }) => {
      const r = run()
      assert.match(r.stdout, /^Native hunt: discover/m, r.stderr)
      assert.doesNotMatch(r.stdout + r.stderr, /is left to claude/)
    })
  } finally { rmSync(other, { recursive: true, force: true }) }
})
await test('setting the owner file after a decline does not hand the declined lens over: the hunt still stops', () => cli(SECURITY, null, ({ run, repo, intakeRan }) => {
  writeFileSync(join(repo, '.git', 'native-hunt-refusal.json'), '{}')
  const r = run()
  assert.equal(r.status, 12)
  assert.match(r.stderr, /^HUNT_REFUSAL_STOP: /m)
  assert.equal(intakeRan(), false)
}))
await test("a hunt started in a subdirectory reads the repository's own setting", () => cli('not json', { bughuntLensProviders: {} }, ({ run, repo }) => {
  const sub = join(repo, 'packages', 'one')
  mkdirSync(sub, { recursive: true })
  const r = run(sub)
  assert.match(r.stdout, /^Native hunt: discover/m, r.stderr)
}))
const checkNonCheckout = () => withHome(null, ({ home }) => {
  assert.ok(isOutsideGit(home))
  const missingProvider = join(home, 'missing-provider')
  const r = spawnSync(process.execPath, [CLI, '--repo', home, '--codex-bin', missingProvider], {
    encoding: 'utf8', env: { ...process.env, HOME: home }
  })
  assert.ifError(r.error)
  assert.equal(r.status, 12)
  assert.ok(r.stderr.includes(`${home} is not a git checkout`), r.stderr)
}, nonCheckoutHome)
await test('a folder that is not a git checkout is named in the error', checkNonCheckout)

await test('the non-checkout fixture uses a writable configured temp directory', () => withHome(null, async ({ home }) => {
  assert.match(safeGit(home, ['rev-parse', '--show-toplevel']).error ?? '', /not a git repository/)
  const previous = process.env.TMPDIR
  const original = fs.mkdtempSync
  let used = false
  try {
    process.env.TMPDIR = home
    fs.mkdtempSync = (prefix, ...args) => {
      if (dirname(prefix) !== home) throw Object.assign(new Error('only the configured temp directory is writable'), { code: 'EROFS' })
      used = true
      return original(prefix, ...args)
    }
    syncBuiltinESMExports()
    await checkNonCheckout()
    assert.equal(used, true)
  } finally {
    fs.mkdtempSync = original
    syncBuiltinESMExports()
    if (previous === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previous
  }
}, nonCheckoutHome))
await test('the non-checkout fixture falls back from a Git directory', () => withHome(null, ({ home }) => {
  const init = spawnSync('git', ['-C', home, 'init', '-q'], { encoding: 'utf8' })
  assert.ifError(init.error)
  assert.equal(init.status, 0, init.stderr)
  const fallback = nonCheckoutHome([home, dirname(home)])
  try {
    assert.equal(dirname(fallback), dirname(home))
    assert.ok(isOutsideGit(fallback))
  } finally { rmSync(fallback, { recursive: true, force: true }) }
}, nonCheckoutHome))
await test("after the owner's decision on a decline, a hunt that would leave a needed lens out stops before any model runs", async () => {
  const decided = repo => {
    const head = spawnSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim(), common = join(repo, '.git')
    publishNativeRefusal({ common, runDir: join(common, 'bughunt/feat/native/run'), intake: { target: { kind: 'branch', label: 'feat', base: 'main', head } },
      leaf: { role: 'hunter', id: '001-hunter', label: 'hunt: security' },
      protocol: { path: 'bughunt/feat/native/run/001-hunter.jsonl', sha256: 'b'.repeat(64), bytes: 1, event: 'error', line: 1 } })
    const [{ digest }] = JSON.parse(spawnSync(process.execPath, [join(dirname(CLI), '../../../../scripts/pandastack.mjs'), 'refusal', 'list', '--repo', repo], { encoding: 'utf8' }).stdout)
    resolveIncident(repo, digest, 'Reviewed by the owner')
    return head
  }
  for (const [owner, own] of [['{"lensProviders":{"logic":"claude"}}', null], [null, { bughuntLensProviders: { logic: 'claude' } }]]) {
    await cli(owner, own, ({ run, repo }) => {
      const head = decided(repo), r = run()
      assert.equal(r.status, 12, r.stdout + r.stderr)
      assert.match(r.stderr, /^logic is left to claude\. .*only a full review by one provider counts/m)
      assert.ok(r.stderr.includes(`Next step: from this checkout at ${head}, run the full hunt in Claude Code: /bughunt --base main\n`), r.stderr)
      assert.doesNotMatch(r.stdout, /^Native hunt:/m)
    })
  }
  // The last one leaves out a lens this change does not need: Codex still runs every lens it does need.
  for (const [owner, own] of [[null, null], [SECURITY, { bughuntLensProviders: {} }], [SECURITY, null]]) await cli(owner, own, ({ run, repo }) => {
    decided(repo)
    const r = run()
    assert.match(r.stdout, /^Native hunt: discover/m, r.stderr)
  })
})
